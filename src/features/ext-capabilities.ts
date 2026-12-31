/**
 * ext-capabilities.ts — 给「用户扩展」用的统一能力包（2026-10-06）
 *
 * ── 为什么有这个东西 ───────────────────────────────────────────────
 * 插件有三套用户扩展：`commands/`（自定义斜杠命令）、`tools/`（自定义 QQ 工具）、
 * `botplay/`（卡片事件模块）。三套的能力面原本**严重不均**：
 *
 *   · botplay 卡片：`card()` / `emit` / `markdown` / `image` / `at` / `store` /
 *     `api()` / **`appId`+`appSecret`** / `appendWake` —— 精装版
 *   · 扩展工具  ：只有裸 `{cwd, manager, sender, replyTarget, exec, ctx, logger}`
 *                 —— 想发张卡得自己 `sender.sendMarkdown(target, text)`，
 *                    以至于主人不得不专门写一个 `send_md.mjs` 来干这一件事
 *   · 自定义命令：**最窄**，只有一个消息 ctx
 *
 * 本模块把「大家都该有」的那部分做成**一套**，三处注入同一个面：
 * 让**第三方作者**写扩展时不用再自己接生。
 *
 * ── 拿到什么（写扩展时直接 `env.xxx` / `caps.xxx`）───────────────────
 *   发送： text(s) / markdown(s) / markdownCard(s) / image(src) / voice(src) /
 *          video(src) / file(src) / media(kind, src) / at(openid)
 *   官方 API： appId / appSecret / api(path, {method, body})
 *              —— ★ 自带 token 与 2 小时缓存，**不依赖 groupAdmin 开关**
 *   持久化： store.load() / store.save(obj)   （落数据根，插件升级不丢）
 *   上下文： appendSilent(text) / appendWake(text)   ← 见下面「安全」
 *   身份：  user.{openid,name,isOwner} / owners / peer.{scope,peerId}
 *   杂项：  log(...)
 *
 * ── ★ 安全：appendSilent 必须过表面守卫 ─────────────────────────────
 * dsh 的 v4 会话格式要求 `system/message`（人设）是 surface 的**第一个节点**
 * （见 `session/surface-guard.ts` 的事故记录）。全新会话里人设还没落，
 * 此时静默 append 会**把整份会话日志写废**。
 * ⇒ 本模块的 `appendSilent` **一律先过 `canSilentlyAppend()`**，不安全就**拒绝执行**
 *   并返回 false（内容不丢：调用方可以改走 `appendWake`）。
 *   `appendWake` 走的是正常回合（dsh 会先补人设），所以**天然安全**。
 *
 * ── 设计取舍 ───────────────────────────────────────────────────
 * 不直接复用 `botplay-ext.ts` 的 `makeExtContext()`：那个 ctx 带 `card()` /
 * `clickCount` / `reloadSelf` 等**卡片专属**成员，给工具/命令用只会让作者困惑。
 * 这里只做「三套共有」的那一层，实现上仍是同一批底层原语（sender / session / token）。
 */
import { getPrevSegment, peekPendingSegment, type SegmentItem, type SegmentSnapshot } from './segment-ledger.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { registerExtToolCard } from './ext-tool-cards.js';
import { dirname, extname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { Logger } from '../types.js';
import { canSilentlyAppend } from '../session/surface-guard.js';
import { selfRestart } from '../commands/exit.js';
import { markTurnDispatched } from '../session/turn-activity.js';
import {
  resolveInterjectOwner,
  executeInterjectOnRecord,
  type InterjectOptions,
} from '../session/interject-owner.js';
import { SettingsReader } from '../model/settings-reader.js';
import { nsPathsOf, DEFAULT_NS } from './ns-guard.js';
import { dshHomePath, resolveProfileName } from '../shared/utils.js';
import { getSessionPrompt, setSessionPrompt, listSessionPrompts, type SessionPromptEntry } from './session-prompt-store.js';
import {
  buildGatewayEventScope,
  getActiveGatewayOwner,
  isGatewayOwnerActive,
  registerGatewayEventListener,
} from './ext-gateway-events.js';
import {
  resolveChannelInfo,
  type ChannelInfo,
  type ChannelInfoOrProvider,
} from './channel-capabilities.js';
import type { QqNudgeInfo } from '../shared/qq-nudge.js';

/** 媒体类型（与 sender.sendMedia 的 kind 对齐） */
export type ExtMediaKind = 'image' | 'voice' | 'video' | 'file';

/** 媒体源：URL 或本机绝对路径（二选一）；file 类型可选显式指定附件显示名 `fileName` */
export interface ExtMediaSource {
  url?: string;
  localPath?: string;
  fileName?: string;
}

/** 宿主 sender 里我们用到的子集（全部 duck-typing + 缺失即降级） */
export interface ExtSenderLike {
  sendText?: (target: unknown, text: string) => Promise<unknown>;
  sendMarkdown?: (target: unknown, content: string) => Promise<unknown>;
  sendMarkdownWithKeyboard?: (target: unknown, content: string, keyboard?: unknown) => Promise<unknown>;
  updateMarkdownCard?: (
    cardRef: string,
    target: unknown,
    content: string,
    keyboard?: unknown,
    opts?: { fallback?: 'send' | 'none'; cardId?: string },
  ) => Promise<{
    updated: boolean;
    mode: string;
    cardHandle?: string;
    messageId?: string;
    error?: string;
  }>;
  bindCardAlias?: (alias: string, cardRef: string, target?: unknown) => boolean;
  supportsCardUpdate?: (target?: unknown) => boolean;
  sendMedia?: (target: unknown, kind: string, source: ExtMediaSource) => Promise<unknown>;
  /** 图文卡片（官方 msg_type=8）；没有就由 env.card 自动降级成 markdown */
  sendTuwenCard?: (target: unknown, card: {
    type: 'tuwen';
    content: { title: string; description: string; url: string; pic_url: string };
  }) => Promise<unknown>;
}

/** 扩展发卡返回句柄结果 */
export interface ExtSendCardResult {
  ok: boolean;
  /** 不透明卡片句柄（可用于 `env.updateCard(cardHandle, ...)`） */
  cardHandle?: string;
  /** 平台消息 ID（若平台返回） */
  messageId?: string;
}

/** 扩展原地更新卡片结果 */
export interface ExtUpdateCardResult {
  ok: boolean;
  mode: 'in-place' | 'fallback-send' | 'unsupported' | 'not-found' | 'failed' | 'uncertain';
  cardHandle?: string;
  messageId?: string;
  error?: string;
}

/** 官方 API 调用结果（与 GroupAdminClient.apiCall 同形） */
export type ExtApiResult =
  | { ok: true; data: unknown }
  | { ok: false; err: { code: string; human: string } };

/** 构造能力包的依赖（能给的都给，给不了的自动降级为「调用返回 false」） */
export interface ExtCapsDeps {
  /** 数据根（store 落盘用）。空 = store 不可用 */
  dataRoot?: string;
  logger?: Logger;
  /** bot 凭证（api / appId / appSecret 用） */
  appId?: string;
  appSecret?: string;
  /**
   * ★ 2026-12-14 复审修（兔子 Major）：**本实例的 settingsNs**（`im-qqbot` / `im-qqbot-2` …）。
   *
   * 原来只从 `deps.config.settingsNs` 取，而多数构造入口（如 `channel-tools.ts`）传的
   * `config` 只有 `{ appId, appSecret }` ⇒ 一律回落到 `im-qqbot` ⇒ 非默认实例的扩展
   * 读写群守则 / 发 `qqbot/settings-changed` 全会打到**默认实例**。
   *
   * ⇒ 所有 `makeExtCaps()` 调用点都必须传它（`mgr.settingsNs` / `config.settingsNs`）。
   */
  settingsNs?: string;
  /** 主人 openid 列表（user.isOwner / owners） */
  owners?: string[];
  /** 当前会话的发送器与目标（没有 = 发送类能力不可用） */
  sender?: ExtSenderLike;
  replyTarget?: unknown;
  /** 按钮点击回调（onInteraction）场景下当前被点卡片的平台消息 ID / 业务 cardId，供 `updateCurrentCard` 零记忆直接原地改卡 */
  currentCardRef?: string;
  currentCardId?: string;
  /** 当前会话的 agent（appendSilent / appendWake / appendInterject 用） */
  agent?: {
    session?: unknown;
    steer?: (msg: unknown) => unknown;
    inject?: (msg: unknown) => unknown;
    followup?: (msg: unknown) => unknown;
  } | undefined;
  /**
   * ★ **按会话标识唤醒 AI**（钩子专用）。`wakeTo(scope, peerId, text)`：
   *   `scope` = `"group" | "c2c"`；`peerId` = 群 openid / 用户 openid。
   *
   * 为什么钩子需要它：钩子没有"当前消息"，拿不到"回谁"，只能**显式点名**目标
   * （通常来自钩子自己的配置文件）。实现走 `agent.followup(createUserMessage(...))` ——
   * 与 `appendWake` 同一条路，是**正常回合**（dsh 会先补人设），不是旁路注入。
   */
  wakeTo?: (scope: string, peerId: string, text: string) => Promise<boolean>;
  /**
   * ★ **按会话标识静默注入上下文**（不唤醒 LLM、不消耗 token、回合安全）。
   * 由宿主（bootstrapGateway）注入，内部走 `safeAppendUserMessage(rec.agent, text, logger)`。
   */
  silentTo?: (scope: string, peerId: string, text: string) => Promise<boolean>;
  /**
   * ★ **订阅 QQ 网关 rawEvent**（如 `GROUP_MEMBER_ROLE_CHANGE` / `'*'`）。
   * 钩子侧会自动绑定到 `registerDispose`，热重载/卸载不泄漏。
   */
  onGatewayEvent?: (
    types: string | string[],
    handler: (eventType: string, data: unknown) => unknown | Promise<unknown>,
  ) => () => void;
  /** 当前会话标识 + 称呼（peer / user 展示用） */
  scope?: string;
  peerId?: string;
  /**
   * 本会话的 **DSH 会话 id**（= `manager.sessionIdFor(scope, peerId)`）。
   * ★ 2026-10-13 加：回灌钩子（`session_watch_lib` 的 `parentEntryOf`）匹配的是
   *   `session/event` 里那个 `session.id`，**不是 `agent.id`**；
   *   命令侧原先连"会话 id"都拿不到 ⇒ 回灌钩子永远挂不上（现象：建完显示「回灌 → 未挂」）。
   */
  peerSessionId?: string;
  /** 触发者（命令的发送者 / 工具的调用会话所属人） */
  actorOpenid?: string;
  actorName?: string;
  /** 带 token 的官方 API 调用（注入了就优先用它，否则用本模块自带的 token 管理） */
  apiCall?: (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<ExtApiResult>;

  /**
   * 踢人（2026-11-17 加，主人要求"踢人暴露给扩展"）
   *
   * 内部走 `GroupAdminClient.removeMembers`（官方 2026-11-16 起「批量移除」已正式开放）。
   * 帮你处理好这几件麻烦事：
   *   · **不用扫码**（用机器人自己的 appId/appSecret 换 token）
   *   · 一次 ≤20 个，超了在这里拦下
   *   · 失败时 `msg` 已经是人话（`40103011`/`40103012` 会直接告诉你"去哪个开关开"）
   *
   * ⚠️ **只认 openid，不认 QQ 号** —— 官方「拉群成员列表」还在内邀中，
   *    所以别指望用它查名单；要名单/QQ 号请走网页版（`/api/qqbot-settings/qun/members`）。
   *
   * @example
   * ```js
   * const r = await env.kick({ openids: [someOpenid] });
   * if (!r.ok) return `踢不动: ${r.msg}`;
   * ```
   */
  kick?: (opts: {
    /** 目标群 openid；不传 = 当前会话所在的群 */
    gid?: string;
    /** 要移除的成员 openid（≤20） */
    openids: string[];
    /** 可选，同时拉黑（⚠️ 官方文档 2026-11-16 已删该字段，服务端还认、随时可能失效） */
    blacklist?: boolean;
  }) => Promise<{ ok: boolean; msg: string }>;
  /** 当前扩展所在脚本的绝对路径（可选，供 `caps.importFresh()` 解析相对子模块路径） */
  extFilePath?: string;
  /**
   * 可选预捕获的网关代次 owner 快照（供惰性构建的入站能力包在首次访问 `ctx.caps` 时沿用进入扩展时的原代次，
   * 防止网关热重建后旧上下文惰性首次读取 `ctx.caps` 捕获到新代次而绕过撤销检查）。
   */
  hasGatewayOwner?: boolean;
  gatewayOwner?: unknown;
  /** 扩展名（store 文件名 / 日志前缀） */
  selfName?: string;
  // ── 2026-10-25：按 docs/extension-contract.md §2 承诺补齐的命名空间 ──
  //   文档写的是 `env.user.openid/name/isOwner`、`env.peer.scope/peerId`，
  //   但类型和实现一直没给 —— 照文档写的扩展（如 proactive-companion 的
  //   isOwnerContext）拿到 undefined，导致"仅主人可用"恒定拒绝。
  /** 当前发言者身份（文档 §2「身份」承诺的字段） */
  user?: {
    openid?: string;
    name?: string;
    /** 是否主人（已比对 owners 白名单，扩展不用自己算） */
    isOwner?: boolean;
  };
  /** 当前会话标识（文档 §2「身份」承诺的字段） */
  peer?: {
    scope?: string;
    peerId?: string;
  };
  /** 宿主注入的通用配置（含 bot 的 appId/appSecret；扩展可自取凭证换 token） */
  config?: { appId?: string; appSecret?: string; [k: string]: unknown };
  /** 便捷布尔：等价于 user.isOwner（顶层，最省事的判据） */
  isOwner?: boolean;
  /** 发送者 openid 的平铺别名（部分扩展按这些名字找身份） */
  senderOpenid?: string;
  userOpenid?: string;
  openid?: string;
  /** 扩展种类：tools / commands（决定 store 落在哪个子目录） */
  kind?: string;
  /**
   * ★ 插件 ctx（"遥控器"）—— 见 {@link ExtCapabilities.kernel}。
   * 由调用方把插件的 cordis Context 原样传进来；不传 = 没有这个能力。
   */
  kernel?: unknown;
  /** ★ 入站操控（只有入站扩展能提供；见 {@link ExtInboundCaps}） */
  inbound?: ExtInboundCaps;
  /** ★ 当前渠道信息或其动态探测提供器（供扩展按平台或按能力分支） */
  channel?: ChannelInfoOrProvider;
  /**
   * 自重启实现（仅供测试注入；生产走内置 `selfRestart`）。
   * ⚠️ 真跑它会 spawn 一个助手去 kill 宿主进程 —— 测试里**必须**用这个接缝替换。
   */
  restartImpl?: (delayMs?: number) => boolean;
}

/** 能力包对外形状（写扩展时看到的就是这个） */
/**
 * ★ **入站操控**（2026-10-12 主人定：并入统一能力包）。
 *
 * 为什么单独成组、而且是**可选**的：这几项只有在"手上有一条正在进站的消息"时才有意义 ——
 * 也就是**入站扩展**（第五套，挂点 onInbound / onDecide）手里。其余四套（工具/命令/
 * 卡片/钩子）大多在"消息早就进完了"的时候才跑，给它们一个空壳只会误导。
 *
 * 于是契约写成：**一套包，五套扩展**；包的公共部分人人都有，
 * 这一组"有值就说明你现在正握着一条消息的处置权"。
 *
 * ⚠️ 三条语义（与入站扩展文档一致，改动前先读 `examples/ext-inbound/README.md`）：
 *   ① annihilate = **不调 next()**：这条不进群历史、不进上下文、不占冷却；
 *   ② rewrite 在早挂点会**连群历史一起改**；
 *   ③ silentInto = 内容**静默进上下文**（不唤醒），与 annihilate 是"消失"vs"安静留下"的区别。
 */
export interface ExtInboundCaps {
  /**
   * 消灭这条消息（早挂点；晚挂点会被拒绝 + 告警）。
   *
   * ★ **`ownerAck`（2026-10-14 新增，唯一能吞主人消息的通道）**
   *   默认情况下**主人的消息永不可被消灭**（白名单最高优先），`annihilate` 会直接返回 false。
   *   但有一类场景是**主人自己的意图**：例如"二档路由隔绝"—— 主人明确要求把带路由标记的
   *   消息投递到别的会话、**且不要留在本会话上下文里**。这时扩展可传 `ownerAck: true`
   *   声明"这条我已经另行投递走了，请允许对主人生效"。
   *
   *   三条纪律：
   *     ① 只在"你确实已经把内容投递到别处"时传，否则主人的话会凭空消失；
   *     ② 用了它**一定落审计**（`result: 'ok-owner-ack'`），事后可查"哪条主人的消息被谁吞了、为什么"；
   *     ③ 它只解开**这一条**的白名单，不影响熔断等其它保护。
   */
  annihilate(opts?: { reason?: string; ownerAck?: boolean }): boolean;
  /** 改写正文（早挂点连群历史一起改） */
  rewrite(opts?: { text?: string; reason?: string }): boolean;
  /** 强制入站：跳过 @门控 / 价值评分 / 群冷却（不等于"她一定会说话"） */
  forceWake(opts?: { reason?: string }): boolean;
  /**
   * 仅静默入站（不唤醒 AI，2026-12-18 新增）：
   *   消息照常走完媒体下载 / 多图多模态组包 / 会话恢复，最后静默写入 AI 上下文（`session.append` 或忙/新会话走 `agent.inject`），
   *   **不触发 `followup` 唤醒 AI**。适合「不唤醒AI」开关：连续发图和说明后，等关闭开关再一并唤醒。
   *   ⚠️ 与 `forceWake` 同时出现时，强唤醒优先于静默。
   */
  silentOnly(opts?: { reason?: string }): boolean;
  /** 覆盖 @ 判定（晚挂点；早挂点会被拒绝 + 告警） */
  decide(opts?: { mention?: 'ignore' | 'force'; reason?: string }): boolean;
  /** 静默进上下文：内容进 AI 上下文、**不唤醒**（走宿主 agent.inject，不拆 tool 配对） */
  silentInto(text?: string | { text?: string; reason?: string }): boolean;
  /**
   * **直接回一句**（2026-11-11 新增；走正常出站，不唤醒 AI、不进会话历史）。
   *
   * 以前入站扩展只能「改写 / 消灭 / 静默注入」，想在收到消息的当下回一句只能做成命令。
   * 现在给这条通道，但有四道约束：
   *   ① 走 `sender.sendMarkdown` + 本条的 replyTarget（引用/分段/限速照旧）；
   *   ② 每次回话**落审计**（署名哪个扩展），出事可查；
   *   ③ 它只是"插件替你说了一句"，模型不会以为自己说过。
   * **不做限频**（2026-11-11 主人定：扩展的自由度不该被替用户砍掉）。
   * @returns true=已发出；false=被限频/环境没接线/发送失败
   */
  reply(text?: string | { text?: string }): Promise<boolean>;
  /** 这条消息所属的 DSH 会话 id（2026-11-11 新增；以前入站 ctx 拿不到） */
  readonly sessionId: string;
  /** 用户维禁言（名单持久化、带期限、过期惰性清理） */
  /** 禁言：成功返回名单条目（{id,until,reason,by}；until=0 表示永久），失败返回 false（原因见审计） */
  muteUser(opts?: { id?: string; minutes?: number; reason?: string; by?: string }): unknown;
  unmuteUser(opts?: { id?: string }): boolean;
  /**
   * **切当前会话的权限档**（2026-11-30 新增；与 `/perm` 命令同款底层）。
   *
   * 用途：扩展在**唤醒前那一刻**按"谁在说话"决定这一回合的权限 —— 主人在场就给全权，
   * 只有陌生人在场就收窄成只读。这就是"AI 自己决定这次该有多少权限"的入口。
   *
   * 档名（宿主的 `dsh-permission-presets` 提供，没装配就拿不到）：
   *   · `read-only`（只读）
   *   · `workspace-write`（工作区写）
   *   · `danger-full-access`（全权 / 不审批）
   *
   * ⚠️ 三条纪律：
   *   ① **只影响本会话**（scope+peerId 由挂载点绑定，扩展拿不到别人的会话坐标）；
   *   ② 切换**即时生效**，但**仅对下一次唤醒有效语义** —— 已经在跑的回合不会中途变权限；
   *   ③ 失败返回 `{ ok:false, msg }`（人话），**扩展应当"失败就放行"**，别因为切不动就把消息丢了。
   *
   * @example
   * ```js
   * // ✅ 推荐：在「唤醒前」挂点里用 wake.segment（刚定格的那段，不会滞后）
   * export async function onWake(wake) {
   *   const ownerSpoke = wake.segment.items.some((it) => wake.owners.includes(it.s));
   *   await wake.switchPermissionPreset(ownerSpoke ? 'danger-full-access' : 'read-only');
   * }
   *
   * // ⚠️ 在早/晚挂点（onInbound / onDecide）里**别用** `ctx.prevSegment()` ——
   * //   那是**上一次**唤醒的快照，会滞后一拍（上一段有主人、这一段的只有群友时，仍会放权）。
   * //   要按"马上要唤醒的这段"判，用 `ctx.pendingSegment()`：
   * const seg = ctx.pendingSegment?.();
   * if (seg && seg.ownerCount > 0) await ctx.switchPermissionPreset('danger-full-access');
   * ```
   */
  switchPermissionPreset(preset: string): Promise<{ ok: boolean; msg: string }>;
  /** 查禁言：null = 没被禁言；否则返回名单条目（过期项惰性清理） */
  isMuted(id?: string): unknown;
  mutedUsers(): unknown[];
  /** 这条消息的只读视图（读的时候现算，不是快照） */
  message: {
    text: string;
    sender: string;
    senderName: string;
    scope: 'group' | 'c2c';
    groupId: string;
    isOwner: boolean;
    mentions: unknown[];
    quoted: { text: string; id?: string; fromSelf?: boolean } | undefined;
    /** QQ 官方戳一戳信息（仅 `message_type=104` / `nudge` 消息有值） */
    nudge: QqNudgeInfo | undefined;
    platform: { mentioned: boolean };
  };
  /** 该扩展自己的持久化（与禁言名单同一个文件） */
  kv: { get(key: string): unknown; set(key: string, value: unknown): boolean };
}

export interface ExtCapabilities {
  /** 当前执行者 openid（群聊=author.member_openid，单聊=author.user_openid） */
  actorOpenid?: string;
  appId: string;
  appSecret: string;
  /** ★ 2026-10-16：数据根（扩展之间共享一小份状态时用它拼固定路径；空串=拿不到，别拿它拼相对路径写盘） */
  dataRoot: string;

  /**
   * ★ 2026-12-14：**实例级群守则**（`groupPrompt`）读写。
   *
   * `read()` 的取值顺序与运行时一致：`settings.yaml` 的 `<ns>.groupPrompt` 优先，
   * 拿不到才回退内存 config（那是设置页保存在自有存储里的值）。
   *
   * `write(text)` 写**插件自有存储**（`qqbot-settings/<profile>/<ns>.json`）并尽力
   * 触发 `qqbot/settings-changed` 热更新；返回是否落盘成功。
   * ⚠️ 如果 `settings.yaml` 里**也有** `groupPrompt`，它会优先覆盖你写的值 ——
   *    这种情况下请去宿主设置页改，或者先清掉那边的值。
   */
  groupPrompt?: {
    read: () => string;
    write: (text: string) => boolean;
  };

  /**
   * ★ 2026-12-14：**单会话群守则**读写（会话级叠加层，见 `session-prompt-store.ts`）。
   *
   * - `read(scope, peerId)` → 该会话的配置；没配过返回 `undefined`
   * - `write(scope, peerId, { mode, text, enabled })` → 写入；`mode='append'` 追加到全局，
   *   `'override'` 完全覆盖全局（`text=''` = 该会话不要群守则）
   * - `clear(scope, peerId)` → 删除该会话配置（恢复跟随全局）
   * - `list()` → 本实例全部会话配置
   *
   * ⚠️ 存储按 **appId 分文件**（多实例隔离），所以 `appId` 拿不到时整个能力不可用。
   * ⚠️ 保存后**下一个回合**生效（提示词已进历史的老会话不会追溯改写）；
   *    pre-step 的去重是完整文本比对，所以下一回合会自动重注新守则。
   */
  sessionPrompt?: {
    read: (scope: string, peerId: string) => SessionPromptEntry | undefined;
    write: (scope: string, peerId: string, opts: { mode: 'append' | 'override'; text: string; enabled?: boolean }) => boolean;
    clear: (scope: string, peerId: string) => boolean;
    list: () => Array<{ sessionKey: string; entry: SessionPromptEntry }>;
  };

  /**
   * 踢人（2026-11-17 加，主人要求"踢人暴露给扩展"）
   *
   * 官方 2026-11-16 起「批量移除群成员」已正式开放，扩展可直接调。
   *   · **不用扫码**（用机器人自己的 appId/appSecret 换 token）
   *   · 一次 ≤20 个，超了在这里拦下
   *   · 失败时 `msg` 已是人话（`40103011`/`40103012` 直接告诉你"去哪个开关开"）
   *
   * ⚠️ **只认 openid，不认 QQ 号** —— 官方「拉群成员列表」还在内邀中，
   *    别指望用它查名单；要名单/QQ 号走网页版那条路。
   *
   * @example
   * ```js
   * const r = await env.caps.kick({ openids: [someOpenid] });
   * if (!r.ok) return `踢不动: ${r.msg}`;
   * ```
   */
  kick?: (opts: {
    /** 目标群 openid；不传 = 当前会话所在的群 */
    gid?: string;
    /** 要移除的成员 openid（≤20） */
    openids: string[];
    /** 可选，同时拉黑（⚠️ 官方文档 2026-11-16 已删该字段，服务端还认、随时可能失效） */
    blacklist?: boolean;
  }) => Promise<{ ok: boolean; msg: string }>;

  /**
   * **上一段消息的快照**（2026-11-17 主人定，给扩展作者用）。
   *
   * 「一段」= 上一次唤醒到现在这段。为什么不能自己查：
   *   · 宿主的 `user/message` 的 `source` 只有 `{ kind: 'user' }`，append 之后 senderId 就没了；
   *   · 防抖窗口虽有 senderId，但 flush 完就销毁，且只覆盖"还没派发的"；
   *   · 落盘台账（msg-history）能查，但要读文件，每回合扫全段太慢。
   *   ⇒ 插件在**入站那一刻**记一笔（`segment-ledger`），唤醒时定格成快照。
   *
   * 返回（没快照时 `undefined`）：
   * ```js
   * {
   *   items: [{ id, s, n, t, k, x, me }],  // ← 与 msg-history.HistoryRec 完全同款
   *   hasOwner: boolean,     // 这段里主人说过话吗
   *   ownerCount: number,    // 主人说了几条
   *   total: number,         // 这段一共几条
   *   wokeByOwner: boolean,  // 这次是不是主人叫醒的
   *   wokeBy: string,        // 触发唤醒那条的 message_id
   *   capturedAt: number,
   * }
   * ```
   */
  prevSegment(): SegmentSnapshot | undefined;

  /**
   * **当前正在累积、还没唤醒的那段**（2026-11-30 新增）。
   *
   * 和 `prevSegment()` 的区别只有一个，但很关键：
   *   · `prevSegment()` = **上一次**唤醒时定格的那段（已经清空、之后不变）；
   *   · `pendingSegment()` = **现在这一刻**已经进来、但还没唤醒的那段（会被下一条继续长大）。
   *
   * 为什么需要它：入站扩展跑在"**唤醒之前**"。这时你想判"这一回合要给多大权限、
   * 该不该接话"，看的是**马上要唤醒的这段**，而它还没定格 —— 用 `prevSegment()`
   * 会拿到上一回合的段，**永远滞后一拍**。
   *
   * ⚠️ 两点时序事实（别踩）：
   *   ① 早挂点 `onInbound` 里，**当前这条已经记进段里了**（`noteSegmentItem` 在
   *      第 3.93 步、早于 3.95 的早挂点）；
   *   ② 段是"上次唤醒以来"累积的，**debounce 攒的一批全在里面** —— 所以它天然就是
   *      主人说的"上段消息"，不需要自己再拼。
   *
   * 返回 `undefined` = 这段时间没有任何消息（或拿不到会话坐标）。`items` 是**副本**。
   */
  pendingSegment(): { items: SegmentItem[]; ownerCount: number; total: number } | undefined;

  at(id: string): string;
  text(s: string): Promise<boolean>;
  markdown(s: string): Promise<boolean>;
  markdownCard(s: string, keyboard?: unknown, opts?: { cardId?: string }): Promise<boolean>;
  /**
   * ★ 发送带按钮卡片并返回可追踪句柄 `{ ok, cardHandle, messageId }`（2026-12-24 新增）。
   * - 可选传入 `{ cardId }` 将本次发出的卡片自动绑定为当前会话下的业务别名；
   * - 后续随时可用 `env.updateCard(res.cardHandle, ...)` 或 `env.updateCard(cardId, ...)` 原地刷新该卡片。
   */
  sendCard(s: string, keyboard?: unknown, opts?: { cardId?: string }): Promise<ExtSendCardResult>;
  /**
   * ★ 原地更新已发送的卡片（支持 `cardUpdate` 的平台如飞书原地刷卡，不支持的平台如 QQ 按 `fallback` 自动降级）。
   * @param cardRef 发卡返回的 `cardHandle`、业务 `cardId` 别名或平台 `messageId`
   * @param s 新 Markdown 正文
   * @param keyboard 新内联按钮（省略或传 `undefined`/`null` 时更新为无按钮终态卡片）
   * @param opts `fallback: 'send'`（默认 `'none'`）在平台不支持或句柄失效时自动发新卡并迁移别名
   */
  updateCard(
    cardRef: string,
    s: string,
    keyboard?: unknown,
    opts?: { fallback?: 'send' | 'none'; cardId?: string },
  ): Promise<ExtUpdateCardResult>;
  /**
   * ★ 在 `onInteraction(ctx, info)` 中零记忆直接更新「用户刚刚点击的那张卡片」（默认 `fallback: 'send'`）。
   * 扩展无需自行保存任何 `message_id` 或 `cardHandle`：飞书等支持编辑的平台直接原地翻页/改状态，QQ 自动降级发新卡。
   */
  updateCurrentCard(
    s: string,
    keyboard?: unknown,
    opts?: { fallback?: 'send' | 'none' },
  ): Promise<ExtUpdateCardResult>;
  /**
   * 发**图文卡片**（官方 msg_type=8；2026-10-29 封装）。
   * `env.card({ title, description, url, pic_url })` —— title ≤50 / description ≤200 / url、pic_url 必 https ≤1024。
   * 卡片发不出去时**自动降级**成「markdown + 封面图」。
   */
  card(payload: { title: string; description?: string; url: string; pic_url?: string }): Promise<boolean>;
  media(kind: ExtMediaKind, source: ExtMediaSource): Promise<boolean>;
  image(source: ExtMediaSource | string): Promise<boolean>;
  voice(source: ExtMediaSource | string): Promise<boolean>;
  video(source: ExtMediaSource | string): Promise<boolean>;
  file(source: ExtMediaSource | string): Promise<boolean>;
  api(path: string, opts?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown }): Promise<ExtApiResult>;
  store: {
    load<T = unknown>(): T | undefined;
    save(value: unknown): boolean;
    path: string;
  };
  /**
   * ★ 登记本工具发出的「回调按钮卡片」（2026-10-08 新增，见 features/ext-tool-cards.ts）。
   *
   * 为什么必须登记：按钮 data 形如 `ext:<工具名>:<卡id>:<按钮id>`，插件收到点击后
   * **要能在注册表里查到这张卡** 才会把事件派发给本工具的 `onInteraction`。
   * 不登记 = 卡照发，但按钮点了没人认（落回原兜底，最终只 ack）。
   *
   * ```js
   * const cardId = 'v' + Date.now().toString(36);
   * env.registerInteractionCard({ cardId, buttonIds: ['yes', 'no'], expireAt: Date.now() + 86400_000 });
   * await env.markdownCard('要投「A」吗？', { content: { rows: [ { buttons: [
   *   { id: 'b1', render_data: { label: '投 A', visited_label: '已投 A', style: 1 },
   *     action: { type: 1, permission: { type: 2 },
   *               data: 'ext:vote:' + cardId + ':yes' } } ] } ] } });
   * ```
   *
   * @param input.cardId 卡 id（必须与按钮 data 里的第二段**完全一致**）
   * @param input.buttonIds 这张卡上所有回调按钮的 id（漏一个 → 那个按钮点了没人认）
   * @param input.expireAt 可选绝对过期时间(ms)；缺省 7 天（投票/签到建议 1~3 天）
   * @returns 是否登记成功；**失败也不影响发卡**（纯旁路）
   */
  registerInteractionCard(input: { cardId: string; buttonIds: string[]; expireAt?: number }): boolean;
  appendSilent(text: string): Promise<boolean>;
  appendWake(text: string): Promise<boolean>;
  /**
   * ★ 2026-12-18：**当前会话即时插话**（让合成消息在当前回合下一步立即生效，而不必等下回合）。
   *   · 优先 `agent.steer`（忙时插进下一步，空闲时立即开新回合）；
   *   · 宿主无 `steer` 且当前忙 → `agent.inject`；空闲且无 `steer` → 退回 `agent.followup`。
   *   · 默认不赋予主人身份；传 `{ asOwner: true, ownerOpenid? }` 且命中本实例主人白名单时，绑定本回合 `turnSenderId`（`env.user.isOwner === true`，不改 `panelTurnAuthorized`）。
   *   · 失败写入 `ext-deliver.log` 并返回 `false`（不抛）。
   */
  appendInterject(text: string, opts?: InterjectOptions): Promise<boolean>;
  /**
   * ★ **唤指定会话的 AI**（钩子 / 定时任务专用）。
   * @param scope `"group"` 群 / `"c2c"` 私聊
   * @param peerId 群 openid 或 用户 openid
   * @param text 要"当成用户说的话"注入的正文（走正常回合，dsh 会先补人设）
   * @returns 已投递 = true；目标会话不存在 / 宿主没接这能力 = false（不抛错）
   */
  wakeTo(scope: string, peerId: string, text: string): Promise<boolean>;
  /**
   * ★ 2026-12-18：**点名向指定会话即时插话**（工具 / 命令 / 钩子 / 入站扩展通用，严格绑定本实例）。
   *   · 与 `wakeTo` 的区别：`wakeTo` 走 `followup` 排下一回合；`interjectTo` 优先 `agent.steer`（忙时直接插进当前回合下一步，空闲时立刻开新回合），无 `steer` 时忙走 `inject`、闲走 `followup`。
   *   · 目标会话已被空闲回收时自动重建再投递；跨实例绝不串台；支持可选 `{ asOwner: true, ownerOpenid? }` 按本实例主人白名单赋予主人身份；失败留痕到 `ext-deliver.log`（不抛）。
   */
  interjectTo(scope: string, peerId: string, text: string, opts?: InterjectOptions): Promise<boolean>;
  /**
   * ★ **向指定 QQ 会话静默注入上下文**（回合安全、不唤醒 LLM、不额外消耗 token）。
   * @param scope `"group"` 群 / `"c2c"` 私聊
   * @param peerId 群 openid 或 用户 openid
   * @param text 要静默写入该会话上下文的文本
   * @returns 写入/排队成功 = true；目标会话不在或失败 = false（失败留痕到 ext-deliver.log，不抛错）
   */
  silentTo(scope: string, peerId: string, text: string): Promise<boolean>;
  /**
   * ★ **订阅本实例的 QQ 网关 rawEvent**（如 `GROUP_MEMBER_ROLE_CHANGE`、`GROUP_BOT_PERMISSION_CHANGE` 或 `'*'`）。
   * 钩子中使用时会自动挂到 `registerDispose`，卸载/重载自动退订。
   * @returns 幂等退订函数
   */
  onGatewayEvent(
    types: string | string[],
    handler: (eventType: string, data: unknown) => unknown | Promise<unknown>,
  ): () => void;
  /**
   * 把**当前回合**标记为 QQ 回合（2026-11-05 主人定，配合设置项 `webTurnSilent`）。
   *
   * 什么时候需要：你不用 `caps.wakeTo()`、而是**直接调宿主底层 API**注入消息
   * （`agent.send` / `agent.inject` / `session.append` …）—— 那条路径插件感知不到，
   * 于是这一回合会被判成「web 回合」，`webTurnSilent` 一开就把回复也静默了。
   *
   * 用法：**在注入之前**调一次即可，之后这一回合的正文照常发 QQ，`turn/end` 自动清。
   * 返回 `false` = 拿不到当前会话记录（说明不是在 QQ 会话上下文里调的）。
   */
  markQqTurn(opts?: { reason?: string }): Promise<boolean>;
  /**
   * ★ 2026-12-18：**切换本会话 AI 忙碌时的新消息策略**（插话 / 排队），让扩展按任务决定 AI 是「专注」还是「边聊边干」。
   *
   * - `'queue'`：专注 —— AI 回合进行中收到的消息先攒着，等本回合结束后再作为下一轮处理；
   * - `'interject'`：边聊边干 —— 消息聚合后插进当前回合的下一步，AI 本轮就能看到；
   * - `null`：清除覆盖，回到设置页「繁忙时的发送行为」（`behavior.debounce.busySendMode`）。
   *
   * 覆盖只存内存、只影响指定会话；重启 / 热重建后自动回到设置页配置。
   * 生效依赖「消息聚合（debounce）」开启：`queue` 覆盖在 AI 回合进行中会同时拦下「@ 秒回」与「静默 0 秒」两条立即放行捷径；
   * 聚合关闭、或回合卡住超过 3 分钟的防堵放行时，宿主限制下仍会插话。
   *
   * @param mode 目标策略
   * @param opts.scope / opts.peerId 目标会话（缺省 = 当前会话；钩子里必须显式传）
   * @param opts.ttlMs 多少毫秒后自动失效（有限正数，≥ 1 秒；非法值返回 false）
   * @param opts.untilTurnEnd 当前（或下一个）回合结束时自动失效（未给 ttlMs 时另带 20 分钟兜底过期）
   * @returns 成功写入返回 true；找不到本实例或参数非法返回 false（不抛）
   *
   * @example
   * ```js
   * // 长任务开始前：让 AI 专注，本回合结束自动恢复
   * await env.caps.setBusySendMode('queue', { untilTurnEnd: true });
   * ```
   */
  setBusySendMode(
    mode: 'queue' | 'interject' | null,
    opts?: { scope?: string; peerId?: string; ttlMs?: number; untilTurnEnd?: boolean },
  ): Promise<boolean>;
  /**
   * 读取会话当前生效的繁忙消息策略。
   * @returns `{ mode, source }`：`source='override'` 表示扩展覆盖中（附 `expiresAt` / `untilTurnEnd` / `by`），
   *   `'config'` 表示沿用设置页；拿不到会话坐标或本实例时返回 `undefined`
   */
  getBusySendMode(opts?: { scope?: string; peerId?: string }): Promise<{
    mode: 'queue' | 'interject';
    source: 'override' | 'config';
    expiresAt?: number;
    untilTurnEnd?: boolean;
    by?: string;
  } | undefined>;
  canAppendSilent(): boolean;
  user: { openid: string; name: string; isOwner: boolean };
  owners: string[];
  peer: { scope: string; peerId: string };
  /** ★ 当前渠道信息与运行时能力（按平台分支读 `env.channel.platform`，按能力分支用 `env.channel.has(...)`） */
  readonly channel: ChannelInfo;
  /** ★ 回灌钩子要的「父会话 id」（= `session/event` 的 `session.id`，不是 agent.id） */
  peerSessionId: string;
  log(...args: unknown[]): void;
  /**
   * ★ **内核句柄（"遥控器"）**= 本插件自己的 cordis Context（`ctx`）。
   *
   * 拿到它就能做**受控能力包做不到的事**：
   * ```js
   * const ctx = env.kernel;
   * ctx.get('sessions')                 // 读/建会话
   * ctx.get('tools')                    // 工具注册表
   * ctx.compaction.compactNow(a, s, id) // 调宿主的上下文压缩
   * ctx.on('session/event', fn)         // 订阅宿主事件
   * ctx.webServer.register({ path, handler })  // 开一个 HTTP 路由
   * ```
   *
   * ⚠️ **三条代价（用之前先读）**：
   * 1. **跟随宿主版本**：`ctx` 的形状由 dsh 决定，宿主升级可能让这段代码失效 ——
   *    所以「成品能力」才是主路，`kernel` 是**逃生舱**。
   * 2. **注册要自己收尾**：`ctx.tools.register()` / `ctx.on()` / `ctx.webServer.register()`
   *    都返回 disposer；不 dispose 的话，热重载会**不断累积**（本插件自己也踩过这个坑，
   *    见维护手册铁律 8：disposer 要存到跨模块实例可见的地方）。
   * 3. **全权限**：它等价于"把遥控器交出去"。这是**你自己机器上、你自己写的代码**，
   *    所以本来就是你的权利 —— 但别把它转手给不信任的代码。
   */
  kernel: unknown;

  /** 注册自己的 HTTP 路由（2026-10-26）—— 让扩展用自有存储 + 自己的 UI 卡片 */
  registerRoute?: (method: string, path: string, handler: (c: unknown) => unknown, idHint?: string) => boolean;

  /**
   * ★ **入站操控**（见 {@link ExtInboundCaps}）：**只有入站扩展（第五套）手里有值** ——
   * 只有它在"一条消息正在进站"的时刻跑。别的四套拿它会是 undefined，这不是缺失，是语义。
   * 平铺在 ctx 上的同款动作（ctx.annihilate 等）与这里是**同一份实现**，不是两套。
   */
  inbound?: ExtInboundCaps;
  /**
   * 按文件最新 `mtime` + `size` 动态加载本地 JS/ESM 子模块，绕过 Node 模块缓存。
   * 解决 `/tools-reload` 仅刷新入口文件、静态 `import` 的 `lib/*.mjs` 不生效的问题。
   *
   * - 相对路径优先相对于当前扩展文件目录（缺省回退 `{dataRoot}/.qqbot-extensions` → `process.cwd()`）；
   * - 支持绝对路径与 `file://` URL；
   * - 仅允许加载本地 `.mjs` / `.js` / `.cjs` 文件；`.cjs` 会同时清理 `require.cache`。
   */
  importFresh<T = Record<string, unknown>>(modulePath: string): Promise<T>;
  /**
   * 触发宿主自重启（等价于内置的 `/bot-restart`）。
   *
   * 实现直接复用插件自己的 `selfRestart()` —— 它已经填平了所有坑
   * （动态识别启动命令、**强制补 `--no-open`**、助手写系统 tmpdir 避开中文路径、
   * detached+unref 保证宿主被杀后照样能拉起）。**别自己 spawn，很容易写错。**
   *
   * @param opts.requireOwner - 默认 `true`：只有主人（`env.user.isOwner`）触发才生效，
   *   防止 AI 被群友一句话钓去重启机器人。**你自己的场景要谁都能重启，就传 `false`。**
   * @param opts.delayMs - 延迟多久开始（默认 1600ms，给回执留时间）
   * @returns 是否已触发（不代表重启成功，只代表助手已脱手启动）
   */
  restart(opts?: { requireOwner?: boolean; delayMs?: number }): boolean;
}

// ── 自带 token 管理（不依赖 groupAdmin 开关，第三方用户也能用）──────────────
//   key = appId；value = { token, expireAt }。token 官方有效期 ~7200s，这里按 60s 余量提前过期。
const tokenCache = new Map<string, { token: string; expireAt: number }>();

async function fetchAccessToken(appId: string, appSecret: string): Promise<string> {
  if (!appId || !appSecret) return '';
  const hit = tokenCache.get(appId);
  if (hit && Date.now() < hit.expireAt) return hit.token;
  const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
  });
  const data = (await res.json()) as { access_token?: string; expires_in?: number | string };
  const token = String(data?.access_token ?? '');
  if (!token) throw new Error('拿 access_token 失败(检查 appId/appSecret)');
  const ttl = Number(data?.expires_in ?? 7200);
  tokenCache.set(appId, { token, expireAt: Date.now() + Math.max(60, ttl - 60) * 1000 });
  return token;
}

/** 「url 或本地路径」→ 媒体源对象（第三方作者常直接传字符串） */
function toMediaSource(src: ExtMediaSource | string): ExtMediaSource {
  if (typeof src === 'string') {
    return /^https?:\/\//i.test(src) ? { url: src } : { localPath: src };
  }
  return src ?? {};
}

/**
 * 造一份扩展能力包。**永远不会抛**：拿不到的依赖 → 对应能力返回 false / 空值。
 *
 * @param deps - 见 {@link ExtCapsDeps}
 * @returns 能力包（见 {@link ExtCapabilities}）
 */
export function makeExtCaps(deps: ExtCapsDeps): ExtCapabilities {
  const logger = deps.logger;
  // ★★ 2026-11-14 修（审查发现）：selfName 必须**惰性求值**。
  //   能力包在"扩展进入之前"就构造好了，那时 deps.selfName 还是上一条消息的值/空值
  //   ⇒ 固化下来会让**所有扩展共用同一个 store 文件**（实测：两个入站扩展互相覆盖数据）。
  const selfNow = (): string => String(deps.selfName ?? 'ext');
  const kind = String(deps.kind ?? 'ext');
  const owners = Array.isArray(deps.owners) ? deps.owners.map(String) : [];
  const appId = String(deps.appId ?? '').trim();
  const appSecret = String(deps.appSecret ?? '');
  const actorOpenid = String(deps.actorOpenid ?? '');
  // 签发本能力包时捕获当前实例网关代次：热重建/卸载后自动撤销旧能力包的延迟 onGatewayEvent / silentTo 权限
  const issuedGwScope = buildGatewayEventScope({
    settingsNs: deps.settingsNs ?? (deps.config as { settingsNs?: unknown } | undefined)?.settingsNs,
    appId,
    dataRoot: deps.dataRoot,
  });
  const issuedGatewayOwner = deps.hasGatewayOwner ? deps.gatewayOwner : getActiveGatewayOwner(issuedGwScope);
  /**
   * 主人判定：**优先采用调用方按「当前发言人」算好的结果**（2026-12-06 CodeRabbit Major）。
   *
   * 为什么：`actorOpenid` 是 `record.senderId` —— 那是**建会话时**记的人，群会话复用时不更新。
   * 群友 B 触发扩展时，这里若自己拿 actorOpenid 比白名单，会得到"B 是主人"（因为 actorOpenid
   * 是主人 A 的）⇒ `user.isOwner` 和 `restart()` 都放行。
   * 调用方（channel-tools）已经按 `record.turnSenderId`（发起当前回合的用户）算好了权威结果，这里直接用；
   * 只有调用方**没传**时才回退到老的比对方式（单实例/无会话上下文的场景）。
   */
  const ownerFlag = (): boolean => {
    if (typeof deps.user?.isOwner === 'boolean') return deps.user.isOwner;
    if (typeof deps.isOwner === 'boolean') return deps.isOwner;
    return actorOpenid !== '' && owners.includes(actorOpenid);
  };

  const storeDir = deps.dataRoot ? join(deps.dataRoot, '.qqbot-extensions', kind, 'data') : '';
  /** store 文件路径 —— **惰性**：每次读写都按当前的 selfName 算（agent 可能还没进扩展） */
  const storePath = (): string => {
    const s = selfNow().replace(/\.(mjs?|cjs|js)$/i, '');
    return storeDir ? join(storeDir, `${s}.json`) : '';
  };

  const warn = (what: string, err: unknown): void => {
    try {
      logger?.warn?.(`[ext-caps] ${selfNow()} ${what} 失败: ${err instanceof Error ? err.message : String(err)}`);
    } catch { /* 日志失败忽略 */ }
  };

  /**
   * 发送失败时把**真实原因**留一份给扩展自己看（2026-11-07 主人要求）。
   *
   * 背景：`send()` 失败只返回 false，真实错误只进 logger.warn ——
   *   宿主 diag 开关默认关的时候，扩展日志里就只剩一个 `false`，
   *   排查"文件为什么没发出去"完全没有线索（实测踩到）。
   * 这里额外往 `{dataRoot}/.qqbot/ext-deliver.log` 追加一行（**不改返回类型**，
   *   扩展仍按 boolean 判断；老扩展零影响）。
   * 文件按 2MB 轮转一份 .1，避免无限增长。
   */
  const noteDeliver = (what: string, ok: boolean, err?: unknown): void => {
    try {
      const root = String(deps.dataRoot ?? '');
      if (!root) return;
      const dir = join(root, '.qqbot');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'ext-deliver.log');
      try {
        if (statSync(file).size > 2 * 1024 * 1024) renameSync(file, `${file}.1`);
      } catch { /* 文件不存在/读不到都无所谓 */ }
      const msg = err === undefined ? '' : ` err=${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
      appendFileSync(file, `[${new Date().toISOString()}] ${selfNow()} ${what} ok=${ok}${msg}
`, 'utf8');
    } catch { /* 观测失败绝不影响发送 */ }
  };

  /** 本次上下文内最近一次 registerInteractionCard 登记的 cardId（发 markdownCard 时自动绑定别名，让老扩展也能免改造原地改卡） */
  let lastRegisteredCardId = String(deps.currentCardId ?? '').trim();
  /** 当前交互卡片句柄（若降级发新卡，自动切到新卡句柄便于单次回调内连续更新） */
  let currentCardRefState = String(deps.currentCardRef ?? '').trim();
  const extractCardMeta = (res: unknown): { cardHandle?: string; messageId?: string } => {
    if (!res || typeof res !== 'object') return {};
    const r = res as {
      cardHandle?: unknown;
      messageId?: unknown;
      id?: unknown;
      message?: { id?: unknown };
      handle?: { parts?: readonly { id?: unknown }[]; ids?: readonly unknown[]; id?: unknown };
    };
    const cardHandle = typeof r.cardHandle === 'string' && r.cardHandle.trim() ? r.cardHandle.trim() : undefined;
    let messageId: string | undefined;
    for (const cand of [r.messageId, r.id, r.message?.id, r.handle?.parts?.[0]?.id, r.handle?.ids?.[0], r.handle?.id]) {
      if (typeof cand === 'string' && cand.trim()) {
        messageId = cand.trim();
        break;
      }
    }
    return { ...(cardHandle ? { cardHandle } : {}), ...(messageId ? { messageId } : {}) };
  };
  const sendCardInternal = async (
    s: string,
    keyboard?: unknown,
    opts?: { cardId?: string },
  ): Promise<ExtSendCardResult> => {
    const t = String(s ?? '');
    if (!t.trim()) {
      noteDeliver('sendCard', false, new Error('empty content'));
      return { ok: false };
    }
    const aliasToBind = String(opts?.cardId ?? lastRegisteredCardId ?? '').trim();
    if (deps.sender?.sendMarkdownWithKeyboard) {
      try {
        const res = await deps.sender.sendMarkdownWithKeyboard(deps.replyTarget, t, keyboard);
        noteDeliver('markdownCard', true);
        const meta = extractCardMeta(res);
        const ref = meta.cardHandle || meta.messageId;
        if (aliasToBind && typeof deps.sender.bindCardAlias === 'function') {
          if (!ref) {
            noteDeliver('bindCardAlias', false, new Error(`no card handle/messageId returned for cardId=${aliasToBind}`));
          } else {
            try {
              const bound = deps.sender.bindCardAlias(aliasToBind, ref, deps.replyTarget);
              if (!bound) {
                noteDeliver('bindCardAlias', false, new Error(`bindCardAlias returned false for cardId=${aliasToBind}`));
              }
            } catch (bindErr) {
              noteDeliver('bindCardAlias', false, bindErr);
            }
          }
        }
        return { ok: true, ...meta };
      } catch (err) {
        noteDeliver('markdownCard', false, err);
        warn('markdownCard', err);
        return { ok: false };
      }
    }
    if (deps.sender?.sendMarkdown) {
      const ok = await send('markdownCard→markdown', () => deps.sender!.sendMarkdown!(deps.replyTarget, t));
      return { ok };
    }
    noteDeliver('sendCard', false, new Error('no sender available'));
    return { ok: false };
  };
  const updateCardInternal = async (
    cardRef: string,
    s: string,
    keyboard?: unknown,
    opts?: { fallback?: 'send' | 'none'; cardId?: string },
  ): Promise<ExtUpdateCardResult> => {
    const t = String(s ?? '');
    if (!t.trim()) {
      noteDeliver('updateCard', false, new Error('empty content'));
      return { ok: false, mode: 'failed', error: 'empty content' };
    }
    const cleanRef = String(cardRef ?? '').trim();
    const fallback = opts?.fallback ?? 'none';
    const aliasId = String(opts?.cardId ?? '').trim() || undefined;

    if (cleanRef && deps.sender?.updateMarkdownCard) {
      try {
        const res = await deps.sender.updateMarkdownCard(cleanRef, deps.replyTarget, t, keyboard, {
          fallback,
          ...(aliasId ? { cardId: aliasId } : {}),
        });
        const mode = (res.mode as ExtUpdateCardResult['mode']) || (res.updated ? 'in-place' : 'failed');
        noteDeliver(`updateCard(${mode})`, Boolean(res.updated), res.updated ? undefined : res.error);
        return {
          ok: Boolean(res.updated),
          mode,
          ...(res.cardHandle ? { cardHandle: res.cardHandle } : {}),
          ...(res.messageId ? { messageId: res.messageId } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        noteDeliver('updateCard', false, err);
        warn('updateCard', err);
        return { ok: false, mode: 'failed', error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (fallback === 'send') {
      const sent = await sendCardInternal(t, keyboard, aliasId ? { cardId: aliasId } : undefined);
      return {
        ok: sent.ok,
        mode: sent.ok ? 'fallback-send' : 'failed',
        ...(sent.cardHandle ? { cardHandle: sent.cardHandle } : {}),
        ...(sent.messageId ? { messageId: sent.messageId } : {}),
      };
    }
    const mode: ExtUpdateCardResult['mode'] = deps.sender?.updateMarkdownCard ? 'not-found' : 'unsupported';
    noteDeliver(`updateCard(${mode})`, false, mode);
    return { ok: false, mode };
  };

  /**
   * 找到**签发本能力包的实例**的 SessionManager（多实例下绝不借用别的实例）：
   *   · 显式有 settingsNs：**只认该命名空间**，未命中（实例已停用/卸载）直接返回 undefined，绝不回退；
   *   · 没有 settingsNs：再按 appId、再按 dataRoot（`resolve()` 归一化）匹配，且必须**唯一命中**，多于 1 个判歧义返回 undefined。
   */
  const resolveOwnManager = async (): Promise<unknown> => {
    const reg = await import('./session-registry.js').catch(() => undefined);
    if (!reg) return undefined;
    const ns = String(deps.settingsNs ?? (deps.config as { settingsNs?: unknown } | undefined)?.settingsNs ?? '').trim();
    if (ns) {
      return typeof reg.getManagerByNs === 'function' ? reg.getManagerByNs(ns) : undefined;
    }
    const normRoot = (r: string): string => {
      const abs = resolvePath(r).replace(/[\\/]+$/, '');
      return process.platform === 'win32' ? abs.replace(/\\/g, '/').toLowerCase() : abs;
    };
    const all = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
    if (appId) {
      const byApp = all.filter((m) => String((m as unknown as { config?: { appId?: string } }).config?.appId ?? '') === appId);
      // 显式有 appId 时同样 fail-closed：未命中（该 appId 实例已停用）或多于 1 个（歧义）一律不回退到 dataRoot
      return byApp.length === 1 ? byApp[0] : undefined;
    }
    const wantRoot = deps.dataRoot ? normRoot(String(deps.dataRoot)) : '';
    if (wantRoot) {
      const byRoot = all.filter((m) => {
        const dr = (m as unknown as { dataRoot?: string }).dataRoot;
        return !!dr && normRoot(String(dr)) === wantRoot;
      });
      if (byRoot.length === 1) return byRoot[0];
    }
    return undefined;
  };

  const send = async (what: string, fn: () => Promise<unknown>): Promise<boolean> => {
    // ★ 2026-11-14 修（审查发现）：成功路径**不要**落盘。
    //   noteDeliver 每次成功都 mkdirSync+statSync+appendFileSync，而发送是热路径 ——
    //   一个扩展连发 10 张图就是 10 次同步写盘，全在 await 之前串行。
    //   留痕的意义只在失败：成功时静默即可。
    try { await fn(); return true; } catch (err) {
      warn(what, err);
      noteDeliver(what, false, err);
      return false;
    }
  };

  return {
    // 分段台账（2026-11-17）：上一段消息的快照，items 与 msg-history.HistoryRec 完全同款
    prevSegment: () => {
      try {
        const sc = String(deps.scope ?? '');
        const pid = String(deps.peerId ?? '');
        // ⑥ 留痕（CodeRabbit）：环境缺失和"还没快照"是两回事，别让扩展作者分不清
        if (!sc || !pid) {
          noteDeliver('prevSegment', false, new Error(`缺少会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
          return undefined;
        }
        const snap = getPrevSegment(`${sc}:${pid}`);
        // 正常查不到快照（本会话还没唤醒过）属于预期情况，保持静默
        return snap;
      } catch (err) {
        noteDeliver('prevSegment', false, err);
        return undefined;
      }
    },
    // ★ 2026-11-30：**正在累积、还没唤醒**的那段。
    //   和 prevSegment 的差别只有一个但很关键：prevSegment 是"上一次唤醒定格的"，滞后一拍；
    //   这个才是"马上要唤醒的这段"—— 入站扩展判"这一回合给多大权限/该不该接话"要靠它。
    pendingSegment: () => {
      try {
        const sc = String(deps.scope ?? '');
        const pid = String(deps.peerId ?? '');
        if (!sc || !pid) {
          noteDeliver('pendingSegment', false, new Error(`缺少会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
          return undefined;
        }
        // 还没消息 = 预期情况（本会话这一段刚被唤醒清空过），保持静默
        return peekPendingSegment(`${sc}:${pid}`);
      } catch (err) {
        noteDeliver('pendingSegment', false, err);
        return undefined;
      }
    },
    // 2026-10-25：把当前执行者 openid 也暴露出来（此前只在内部用于算 user.isOwner，
    // 扩展侧读 caps.actorOpenid 一直是 undefined，与 actorOpenid 这个已文档化的 deps 字段不对称）。
    actorOpenid: actorOpenid || undefined,
    appId,
    appSecret,
    // ★ 2026-10-16：把**数据根**也暴露出来。
    //   原因：`store` 是"每个扩展自己一份"（storeFile 按 selfName 分），
    //   而扩展之间要**共享一小份状态**时（例：`sticker_auto` 工具写开关、
    //   `outbound/sticker-semantic.mjs` 读同一个开关）需要一个**两边都算得出来的固定路径**。
    //   无 dataRoot 时是空串 —— 扩展自己判空降级，不要拿它拼相对路径写盘。
    dataRoot: String(deps.dataRoot ?? ''),

    // ── 群守则（2026-12-14）──────────────────────────────────────────
    //   实例级：settings.yaml 优先 → 内存 config（自有存储）兜底
    //   会话级：按 appId 分文件存储（多实例隔离）
    groupPrompt: (() => {
      const ns = String(deps.settingsNs ?? (deps.config as { settingsNs?: unknown } | undefined)?.settingsNs ?? '').trim() || DEFAULT_NS;
      /** 自有存储路径：新布局 `qqbot-settings/<profile>/<ns>.json` + 老布局 `qqbot-settings/<ns>.json` */
      const ownPaths = () => nsPathsOf(dshHomePath(), ns, resolveProfileName());
      /**
       * 读一个自有设置 JSON，**三态**返回。
       *
       * ★ 2026-12-14 复审修（兔子 Major）：必须区分「不存在」与「读/解析失败」——
       *   前者可以空建，后者必须拒写（否则会把 appId/appSecret/owners 全抹掉）。
       */
      const readOwnObj = (p: string): { status: 'ok'; data: Record<string, unknown> } | { status: 'missing' } | { status: 'error'; err: unknown } => {
        try {
          const parsed = JSON.parse(readFileSync(p, 'utf8')) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { status: 'error', err: new Error('自有设置文件根结构不是对象') };
          }
          return { status: 'ok', data: parsed as Record<string, unknown> };
        } catch (err) {
          if ((err as { code?: string })?.code === 'ENOENT') return { status: 'missing' };
          return { status: 'error', err };
        }
      };
      return {
        // ★ 三层读取：settings.yaml 优先 → 自有存储（新布局 → 老布局）→ 内存 config
        read: (): string => {
          try {
            const gp = new SettingsReader().readGroupPrompt(ns, true);
            if (gp) return gp;
          } catch (err) { noteDeliver('groupPrompt.read(settings.yaml)', false, err); }
          try {
            const { file, legacyFile } = ownPaths();
            let r = readOwnObj(file);
            // ★ 同源补漏（Gemini 抓出）：新布局没有时也要回退老布局，否则老用户 read() 恒空
            if (r.status === 'missing' && legacyFile && legacyFile !== file) r = readOwnObj(legacyFile);
            if (r.status === 'error') noteDeliver('groupPrompt.read(own)', false, r.err);
            else if (r.status === 'ok') {
              const gp = String((r.data as { groupPrompt?: unknown }).groupPrompt ?? '').trim();
              if (gp) return gp;
            }
          } catch (err) { noteDeliver('groupPrompt.read(own)', false, err); }
          return String((deps.config as { groupPrompt?: unknown } | undefined)?.groupPrompt ?? '').trim();
        },
        write: (text: string): boolean => {
          // ⚠️ 只写**插件自有存储**（绝不写 cordis.patch.yml —— 会触发热更新自反馈闭环）
          let file = '';
          let cur: Record<string, unknown> = {};
          try {
            const paths = ownPaths();
            file = paths.file;
            const { legacyFile } = paths;
            // ★ 2026-12-14 复审修（兔子 Major）：**新布局不存在时要先读老布局**。
            //   否则「只改群守则」会用仅含 groupPrompt 的新文件遮蔽老文件里的
            //   appId / appSecret / owners 等全部设置（新文件优先，老文件就失效了）。
            const primary = readOwnObj(file);
            if (primary.status === 'ok') {
              cur = primary.data;
            } else if (primary.status === 'error') {
              noteDeliver('groupPrompt.write(read)', false, primary.err);
              return false;
            } else if (legacyFile && legacyFile !== file) {
              const lg = readOwnObj(legacyFile);
              if (lg.status === 'ok') cur = lg.data;
              else if (lg.status === 'error') {
                noteDeliver('groupPrompt.write(read-legacy)', false, lg.err);
                return false;
              }
            }
          } catch (err) {
            noteDeliver('groupPrompt.write(resolve)', false, err);
            return false;
          }
          cur.groupPrompt = String(text ?? '');
          let tmp = '';
          let renamed = false;
          try {
            mkdirSync(dirname(file), { recursive: true });
            tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
            // 自有存储含 appSecret ⇒ 显式 0600（POSIX 生效，Windows 自动忽略，无副作用）
            writeFileSync(tmp, JSON.stringify(cur, null, 2), { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, file);
            renamed = true;
            // 尽力触发热更新（kernel 就是插件的 cordis Context；拿不到就算了，下次重启生效）
            try {
              const k = deps.kernel as { emit?: (ev: string, ...args: unknown[]) => unknown } | undefined;
              if (k && typeof k.emit === 'function') k.emit('qqbot/settings-changed', ns);
            } catch { /* ignore */ }
            return true;
          } catch (err) {
            noteDeliver('groupPrompt.write', false, err);
            return false;
          } finally {
            if (tmp && !renamed) {
              try { unlinkSync(tmp); } catch { /* ignore */ }
            }
          }
        },
      };
    })(),
    sessionPrompt: (() => {
      const dataRoot = String(deps.dataRoot ?? '').trim();
      const appId = String(deps.appId ?? '').trim();
      // 拿不到 dataRoot 或 appId ⇒ 能力不可用（存储按 appId 分文件，缺一个都拼不出路径）
      if (!dataRoot || !appId) return undefined;
      const ns = String(deps.settingsNs ?? (deps.config as { settingsNs?: unknown } | undefined)?.settingsNs ?? '').trim() || DEFAULT_NS;
      const inst = { appId, ns };
      // ★ 参数校验（兔子 Minor）：只认 group/c2c，且 peerId 非空 —— 防脏键落盘
      const keyOf = (scope: string, peerId: string): string => {
        const sc = String(scope ?? '').trim();
        const pid = String(peerId ?? '').trim();
        if ((sc !== 'group' && sc !== 'c2c') || !pid) return '';
        return `qqbot:${appId}:${sc}:${pid}`;
      };
      return {
        read: (scope: string, peerId: string) => {
          const k = keyOf(scope, peerId);
          if (!k) return undefined;
          return getSessionPrompt(dataRoot, inst, k);
        },
        write: (scope: string, peerId: string, opts: { mode: 'append' | 'override'; text: string; enabled?: boolean }) => {
          const k = keyOf(scope, peerId);
          if (!k) { noteDeliver('sessionPrompt.write', false, new Error(`参数非法 scope=${scope} peerId=${peerId}`)); return false; }
          const ok = setSessionPrompt(dataRoot, inst, k, {
            mode: opts?.mode === 'override' ? 'override' : 'append',
            text: String(opts?.text ?? ''),
            enabled: opts?.enabled !== false,
          });
          if (!ok) noteDeliver('sessionPrompt.write', false, new Error('落盘失败（详见 session-prompt-store 日志）'));
          return ok;
        },
        clear: (scope: string, peerId: string) => {
          const k = keyOf(scope, peerId);
          if (!k) { noteDeliver('sessionPrompt.clear', false, new Error(`参数非法 scope=${scope} peerId=${peerId}`)); return false; }
          // ★ 复审修（Gemini Minor，修正本鲸先前写反的注释）：
          //   `clearSessionPrompt` 在「原本就不存在」时返回 **false**（next.delete 为 false）——
          //   所以改用 `setSessionPrompt(..., undefined)` 走「清空」语义：
          //   它「本来就没有」时返回 true（无需落盘）、读/写失败才返回 false。
          const ok = setSessionPrompt(dataRoot, inst, k, undefined);
          if (!ok) noteDeliver('sessionPrompt.clear', false, new Error('落盘失败'));
          return ok;
        },
        list: () => listSessionPrompts(dataRoot, inst),
      };
    })(),
    // ── @人 ────────────────────────────────────────────────────────
    at: (id: string) => `<@${String(id ?? '')}>`,

    // ── 发送 ───────────────────────────────────────────────────────
    text: (s: string) => {
      const t = String(s ?? '');
      // ⚠️ 用 trim 判"空"，但发出去的仍是原文（不裁剪内容语义）
      if (!t.trim()) return Promise.resolve(false);
      // 部分发送器（如 QQBotSender / 入站扩展侧）仅实现 sendMarkdown、未单设 sendText；
      // 缺 sendText 时自动回退 sendMarkdown，避免 caps.text() 静默返回 false 吞消息。
      const fn = deps.sender?.sendText ?? deps.sender?.sendMarkdown;
      if (!fn) return Promise.resolve(false);
      return send('text', () => fn.call(deps.sender, deps.replyTarget, t));
    },
    markdown: (s: string) => {
      const t = String(s ?? '');
      if (!t.trim() || !deps.sender?.sendMarkdown) return Promise.resolve(false);
      return send('markdown', () => deps.sender!.sendMarkdown!(deps.replyTarget, t));
    },
    markdownCard: async (s: string, keyboard?: unknown, opts?: { cardId?: string }) => {
      const r = await sendCardInternal(s, keyboard, opts);
      return r.ok;
    },
    sendCard: (s: string, keyboard?: unknown, opts?: { cardId?: string }) => sendCardInternal(s, keyboard, opts),
    updateCard: (cardRef: string, s: string, keyboard?: unknown, opts?: { fallback?: 'send' | 'none'; cardId?: string }) =>
      updateCardInternal(cardRef, s, keyboard, opts),
    updateCurrentCard: async (s: string, keyboard?: unknown, opts?: { fallback?: 'send' | 'none' }) => {
      const ref = String(currentCardRefState || deps.currentCardId || lastRegisteredCardId || '').trim();
      const cardId = String(deps.currentCardId || lastRegisteredCardId || '').trim() || undefined;
      const res = await updateCardInternal(ref, s, keyboard, {
        fallback: opts?.fallback ?? 'send',
        ...(cardId ? { cardId } : {}),
      });
      if (res.ok && (res.cardHandle || res.messageId)) {
        currentCardRefState = res.cardHandle || res.messageId || currentCardRefState;
      }
      return res;
    },
    card: async (payload: { title: string; description?: string; url: string; pic_url?: string }) => {
      const p = (payload && typeof payload === 'object' ? payload : {}) as { title?: unknown; description?: unknown; url?: unknown; pic_url?: unknown };
      const title = String(p.title ?? '').trim().slice(0, 50);
      const url = String(p.url ?? '').trim();
      if (!title || !url) return false;
      const description = (String(p.description ?? '').trim() || title).slice(0, 200);
      const pic_url = String(p.pic_url ?? '').trim();
      const body = { type: 'tuwen' as const, content: { title, description, url, pic_url } };
      if (deps.sender?.sendTuwenCard) {
        const ok = await send('card', () => deps.sender!.sendTuwenCard!(deps.replyTarget, body));
        if (ok) return true;
      }
      // 降级：markdown + 封面
      if (deps.sender?.sendMarkdown) {
        const md = `**${title}**\n\n${description}\n\n${pic_url ? `![](${pic_url})\n\n` : ''}${url}`;
        return send('card→markdown', () => deps.sender!.sendMarkdown!(deps.replyTarget, md));
      }
      return false;
    },
    media: (k: ExtMediaKind, source: ExtMediaSource) => {
      if (!deps.sender?.sendMedia) {
        // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
        //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
        //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
        noteDeliver('media', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
        return Promise.resolve(false);
      }
      return send(`media(${k})`, () => deps.sender!.sendMedia!(deps.replyTarget, k, toMediaSource(source)));
    },
    image: (source) => {
      if (!deps.sender?.sendMedia) {
        // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
        //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
        //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
        noteDeliver('image', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
        return Promise.resolve(false);
      }
      return send('image', () => deps.sender!.sendMedia!(deps.replyTarget, 'image', toMediaSource(source)));
    },
    voice: (source) => {
      if (!deps.sender?.sendMedia) {
        // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
        //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
        //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
        noteDeliver('voice', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
        return Promise.resolve(false);
      }
      return send('voice', () => deps.sender!.sendMedia!(deps.replyTarget, 'voice', toMediaSource(source)));
    },
    video: (source) => {
      if (!deps.sender?.sendMedia) {
        // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
        //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
        //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
        noteDeliver('video', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
        return Promise.resolve(false);
      }
      return send('video', () => deps.sender!.sendMedia!(deps.replyTarget, 'video', toMediaSource(source)));
    },
    file: (source) => {
      if (!deps.sender?.sendMedia) {
        // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
        //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
        //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
        noteDeliver('file', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
        return Promise.resolve(false);
      }
      return send('file', () => deps.sender!.sendMedia!(deps.replyTarget, 'file', toMediaSource(source)));
    },

    // ── 官方 API（自带 token；注入了 apiCall 就优先用注入的）──────────
    api: async (path, opts) => {
      const method = (opts?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'DELETE';
      const p = String(path ?? '');
      if (!p) return { ok: false, err: { code: 'BAD_PATH', human: 'path 不能为空' } };
      if (typeof deps.apiCall === 'function') {
        try { return await deps.apiCall(method, p, opts?.body); } catch (err) { warn('api(injected)', err); }
      }
      try {
        const token = await fetchAccessToken(appId, appSecret);
        if (!token) return { ok: false, err: { code: 'NO_CREDENTIALS', human: '未配置 appId/appSecret' } };
        const res = await fetch(`https://api.bot.qq.com${p.startsWith('/') ? p : `/${p}`}`, {
          method,
          headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
          ...(opts?.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        });
        const text = await res.text();
        let data: unknown = text;
        try { data = JSON.parse(text); } catch { /* 非 JSON 原样返回 */ }
        if (!res.ok) return { ok: false, err: { code: String(res.status), human: `HTTP ${res.status}: ${text.slice(0, 200)}` } };
        return { ok: true, data };
      } catch (err) {
        return { ok: false, err: { code: 'THROW', human: err instanceof Error ? err.message : String(err) } };
      }
    },

    /**
     * 踢人（2026-11-17）：官方「批量移除群成员」已正式开放，扩展直接调。
     *
     * 只认 openid；不用扫码；错误码翻成人话。
     * 内部复用 `deps.groupAdmin.removeMembers`（有就用），没有再自己打 API。
     */
    kick: async (opts) => {
      const ids = (Array.isArray(opts?.openids) ? opts!.openids : [])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean);
      if (!ids.length) return { ok: false, msg: 'openids 为空' };
      if (ids.length > 20) return { ok: false, msg: `一次最多 20 个 openid，你给了 ${ids.length} 个` };
      // ★ 2026-11-17 CodeRabbit：只有**群会话**才拿 peerId 当默认 gid。
      //   私聊里 deps.peerId 是那个**用户**的 openid，当群 ID 用会往 `users/{openid}` 发群请求，
      //   非空检查拦不住 ⇒ 必须显式传 gid。
      const scopeOfCaps = String(deps.scope ?? '').trim();
      const gid = String(opts?.gid ?? '').trim()
        || (scopeOfCaps === 'group' ? String(deps.peerId ?? '').trim() : '');
      if (!gid) {
        return {
          ok: false,
          msg: scopeOfCaps === 'group'
            ? '拿不到群 openid（当前群会话没带 peerId？）'
            : 'kick 只能在群里用，或者显式传 gid（当前不在群会话里）',
        };
      }

      // 优先用插件已经建好的 GroupAdminClient（它有 token 缓存 + 错误码表）
      const ga = (deps as { groupAdmin?: { removeMembers?: (...a: unknown[]) => Promise<unknown> } }).groupAdmin;
      if (ga && typeof ga.removeMembers === 'function') {
        try {
          const r = (await ga.removeMembers(gid, ids, opts?.blacklist === true)) as {
            ok?: boolean;
            err?: { code?: string; human?: string };
            data?: unknown;
          };
          if (r?.ok === true) return { ok: true, msg: `已提交移出 ${ids.length} 人` };
          const code = String(r?.err?.code ?? '');
          const human = String(r?.err?.human ?? '') || code || '平台无返回';
          return { ok: false, msg: `${human}${code ? ` [code=${code}]` : ''}` };
        } catch (err) {
          warn('kick(groupAdmin)', err);
        }
      }

      // 兜底：自己的 token 直接打
      try {
        const token = await fetchAccessToken(appId, appSecret);
        if (!token) {
          noteDeliver('kick', false, new Error('未配置 appId/appSecret'));
          return { ok: false, msg: '未配置 appId/appSecret' };
        }
        const res = await fetch(`https://api.bot.qq.com/v2/groups/${encodeURIComponent(gid)}/batch_remove_members`, {
          method: 'POST',
          headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            member_openids: ids,
            ...(opts?.blacklist === true ? { add_to_member_blacklist: true } : {}),
          }),
        });
        const text = await res.text();
        if (!res.ok) {
          let human = `HTTP ${res.status}: ${text.slice(0, 200)}`;
          try {
            const j = JSON.parse(text) as { message?: string; code?: number };
            const hint =
              j.code === 40103011
                ? '机器人关闭了「移除群成员」权限 → 去 QQ 开放平台 WEB 管理端打开'
                : j.code === 40103012
                  ? '群主关闭了操作权限 → 让群主在群设置里给机器人打开「移除群成员」'
                  : '';
            human = [hint, j.message].filter(Boolean).join(' / ') || human;
          } catch { /* 非 JSON */ }
          return { ok: false, msg: human };
        }
        return { ok: true, msg: `已提交移出 ${ids.length} 人` };
      } catch (err) {
        return { ok: false, msg: err instanceof Error ? err.message : String(err) };
      }
    },

    // ── 持久化（落数据根，插件升级/重装不丢）─────────────────────────
    store: {
      // ★ 2026-11-14（CodeRabbit）：load/save 是动态求值，path 却被构造时固化 —— 改成 getter
      get path() { return storePath(); },
      load<T = unknown>(): T | undefined {
        if (!storePath()) return undefined;
        try {
          if (!existsSync(storePath())) return undefined;
          return JSON.parse(readFileSync(storePath(), 'utf8')) as T;
        } catch (err) { warn('store.load', err); return undefined; }
      },
      save(value: unknown): boolean {
        if (!storePath()) return false;
        try {
          mkdirSync(dirname(storePath()), { recursive: true });
          writeFileSync(storePath(), JSON.stringify(value ?? null, null, 2), 'utf8');
          return true;
        } catch (err) { warn('store.save', err); return false; }
      },
    },

    // ── 回调按钮卡片登记（2026-10-08 新增）──────────────────────────
    //   工具发卡时调一下，把 cardId / buttonIds 登记进
    //   `{dataRoot}/.qqbot/ext-tool-cards.json` —— 点击事件到达时插件靠它认领
    //   （分发链见 features/ext-tool-interaction.ts）。
    //   ⚠️ 纯旁路：登记失败**不影响发卡**（卡照发，只是按钮点了落回原兜底、最终只 ack）。
    registerInteractionCard: (input) => {
      try {
        if (!deps.dataRoot) return false;
        const cardId = String(input?.cardId ?? '').trim();
        const buttonIds = (Array.isArray(input?.buttonIds) ? input.buttonIds : [])
          .map((x) => String(x ?? '').trim())
          .filter(Boolean);
        if (!cardId || buttonIds.length === 0) return false;
        const expireAt = Number(input?.expireAt);
        const ttlMs = Number.isFinite(expireAt) && expireAt > Date.now() ? expireAt - Date.now() : undefined;
        lastRegisteredCardId = cardId;
        return registerExtToolCard(deps.dataRoot, {
          toolName: selfNow(),
          cardId,
          buttonIds,
          scope: String(deps.scope ?? ''),
          targetId: String(deps.peerId ?? ''),
          ...(ttlMs === undefined ? {} : { ttlMs }),
        });
      } catch (err) {
        warn('registerInteractionCard', err);
        return false;
      }
    },

    // ── 上下文（★ appendSilent 必须过表面守卫）───────────────────────
    appendSilent: async (text: string): Promise<boolean> => {
      const t = String(text ?? '').trim();
      if (!t) return false;
      const session = deps.agent?.session as { append?: (type: string, data: unknown, opts?: { surfaceOp?: string }) => unknown } | undefined;
      if (!session || typeof session.append !== 'function') return false;
      if (!canSilentlyAppend(session)) {
        try {
          logger?.debug?.('[ext-caps] appendSilent 被拒：该会话人设尚未落盘(surface 首节点不是 system/message)，硬写会报废会话日志');
        } catch { /* ignore */ }
        return false;
      }
      try {
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: t }], source: { kind: 'user' } }), { surfaceOp: 'append' });
        return true;
      } catch (err) { warn('appendSilent', err); return false; }
    },
    appendWake: async (text: string): Promise<boolean> => {
      const t = String(text ?? '').trim();
      if (!t) return false;
      const agent = deps.agent;
      // 走正常回合：dsh 会先补人设 → 天然安全，不需要表面守卫
      if (agent && typeof agent.followup === 'function') {
        try {
          let rec: { agent?: unknown; turnActive?: boolean; turnDispatched?: boolean; turnSenderId?: string } | undefined;
          const sc = String(deps.scope ?? '').trim();
          const pid = String(deps.peerId ?? '').trim();
          if (sc && pid) {
            try {
              const reg = await import('./session-registry.js');
              // ★ 2026-12-06（CodeRabbit PR #127 Major）：多实例下禁止用 findManagerByPeer（会命中别的实例）——
              //   仅从属于本能力包实例的 manager（优先按 appId / dataRoot 精确归属，其次按 agent 引用相等）里取记录。
              const normRoot = (r: string): string => {
                const trimmed = r.replace(/[\\/]+$/, '');
                return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
              };
              const wantRoot = deps.dataRoot ? normRoot(String(deps.dataRoot)) : '';
              const allMgrs = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
              let ownMgr: { findByPeer?: (s: never, id: string) => unknown } | undefined;
              for (const m of allMgrs) {
                const mAny = m as unknown as { config?: { appId?: string }; dataRoot?: string; findByPeer?: (s: never, id: string) => unknown };
                if (appId && String(mAny.config?.appId ?? '') === appId) { ownMgr = mAny; break; }
                if (!appId && wantRoot && mAny.dataRoot && normRoot(String(mAny.dataRoot)) === wantRoot) { ownMgr = mAny; break; }
              }
              if (ownMgr?.findByPeer) {
                rec = ownMgr.findByPeer(sc as never, pid) as
                  | { agent?: unknown; turnActive?: boolean; turnDispatched?: boolean; turnSenderId?: string }
                  | undefined;
              } else {
                // 无法按 appId/dataRoot 锁定实例时，仅认领 agent 引用完全相同的记录，绝不借用别的实例
                for (const m of allMgrs) {
                  const cand = m.findByPeer(sc as never, pid) as
                    | { agent?: unknown; turnActive?: boolean; turnDispatched?: boolean; turnSenderId?: string }
                    | undefined;
                  if (cand && cand.agent === agent) { rec = cand; break; }
                }
              }
            } catch (regErr) {
              // 区分「会话表查询异常」与「最终投递失败」：下面仍会降级尝试投递，别误报最终投递失败
              noteDeliver('appendWake:lookup', false, regErr);
            }
          }
          // ★ 2026-12-06（CodeRabbit 第九轮 Minor）：确保唤醒目标与状态写入指向同一个活 agent ——
          //   若 await 动态导入期间发生了 fork 换代，优先投递给当前最新的 rec.agent；
          //   若新 rec.agent 不可用则拒绝并留痕，绝不对旧 agent 投递却把新 rec 标成忙碌。
          const recAgent = rec?.agent as { followup?: (m: unknown) => void } | undefined;
          let targetAgent: { followup?: (m: unknown) => void } = agent;
          if (rec && recAgent && recAgent !== agent) {
            if (typeof recAgent.followup !== 'function') {
              noteDeliver('appendWake', false, new Error('会话已换代且新 agent 无 followup，已跳过投递'));
              return false;
            }
            targetAgent = recAgent;
          }
          const matchedRec = rec && (!rec.agent || rec.agent === targetAgent) ? rec : undefined;
          const hostBusy = matchedRec?.turnDispatched === true;
          if (matchedRec && !hostBusy) matchedRec.turnSenderId = undefined;
          targetAgent.followup!(createUserMessage({ content: [{ type: 'text', text: t }], source: { kind: 'user' } }));
          if (matchedRec) markTurnDispatched(matchedRec as never, Date.now(), { refresh: !hostBusy });
          return true;
        } catch (err) { warn('appendWake', err); noteDeliver('appendWake', false, err); return false; }
      }
      // 没有 followup 能力 ⇒ 退回静默 append（仍受守卫保护）
      return false;
    },
    /**
     * ★ 2026-12-18：当前会话即时插话（复用 executeInterjectOnRecord：仅看 turnDispatched 判忙、
     *   预占位窗口走 inject 不抢跑、异常回滚状态、支持可选 `{ asOwner, ownerOpenid }`）。
     */
    appendInterject: async (text: string, opts?: InterjectOptions): Promise<boolean> => {
      try {
        const t = String(text ?? '').trim();
        if (!t) { noteDeliver('appendInterject', false, new Error('text 为空')); return false; }
        if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
          noteDeliver('appendInterject', false, new Error('网关已热重建或卸载，旧能力包已失效'));
          return false;
        }
        const baseAgent = deps.agent as {
          steer?: (m: unknown) => void;
          inject?: (m: unknown) => void;
          followup?: (m: unknown) => void;
        } | undefined;
        if (!baseAgent) { noteDeliver('appendInterject', false, new Error('当前无会话 agent')); return false; }

        type RecLike = {
          agent?: { steer?: (m: unknown) => void; inject?: (m: unknown) => void; followup?: (m: unknown) => void };
          sessionId?: string;
          turnActive?: boolean;
          turnActiveAt?: number;
          turnDispatched?: boolean;
          turnSenderId?: string;
          panelTurnAuthorized?: boolean;
          turnOrigin?: 'qq' | 'external';
          interjectLifted?: boolean;
          turnStartAt?: number;
          lastInboundAt?: number;
          lastActivity?: number;
        };
        const sc = String(deps.scope ?? '').trim();
        const pid = String(deps.peerId ?? '').trim();
        const hasCoord = sc !== '' || pid !== '';
        let rec: RecLike | undefined;
        let ownMgr: {
          findByPeer?: (s: never, id: string) => unknown;
          clearWebDirectTurn?: (sid: string | undefined) => void;
          getOwners?: () => string[];
        } | undefined;

        if (hasCoord) {
          if ((sc !== 'group' && sc !== 'c2c') || !pid) {
            noteDeliver('appendInterject', false, new Error(`会话坐标非法 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
            return false;
          }
          ownMgr = (await resolveOwnManager()) as typeof ownMgr;
          if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
            noteDeliver('appendInterject', false, new Error('网关已热重建或卸载，旧能力包已失效'));
            return false;
          }
          if (!ownMgr || typeof ownMgr.findByPeer !== 'function') {
            noteDeliver('appendInterject', false, new Error('找不到本实例的会话管理器（可能已停用/卸载），拒绝向悬空 agent 投递'));
            return false;
          }
          rec = ownMgr.findByPeer(sc as never, pid) as RecLike | undefined;
          if (!rec) {
            noteDeliver('appendInterject', false, new Error(`当前会话已关闭或被回收 (${sc}:${pid})，拒绝向悬空 agent 投递`));
            return false;
          }
        }

        const liveOwners = typeof ownMgr?.getOwners === 'function' ? ownMgr.getOwners() : deps.owners;
        const ownerRes = resolveInterjectOwner(liveOwners, opts);
        if (!ownerRes.ok) {
          noteDeliver('appendInterject', false, new Error(ownerRes.reason));
          return false;
        }
        const ownerId = ownerRes.ownerId;
        let targetAgent = baseAgent;
        if (rec?.agent && rec.agent !== baseAgent) {
          targetAgent = rec.agent;
        }
        const matchedRec = rec && (!rec.agent || rec.agent === targetAgent) ? rec : undefined;
        if (ownerId && !matchedRec) {
          noteDeliver('appendInterject', false, new Error('无法定位可绑定的会话记录，拒绝以主人身份插话'));
          return false;
        }
        const msg = createUserMessage({ content: [{ type: 'text', text: t }], source: { kind: 'user' } });
        const r = executeInterjectOnRecord({
          agent: targetAgent,
          record: matchedRec,
          message: msg,
          ownerId,
          clearWebDirectTurn: (sid) => ownMgr?.clearWebDirectTurn?.(sid),
          liftWebTurnSilent: true,
        });
        if (!r.ok) {
          noteDeliver('appendInterject', false, new Error(r.reason));
          return false;
        }
        return true;
      } catch (err) {
        warn('appendInterject', err);
        noteDeliver('appendInterject', false, err);
        return false;
      }
    },
    /**
     * ★ 2026-11-05（主人定）：把**当前回合**标记为 QQ 回合。
     *
     * 为什么需要：扩展作者可能不用 `caps.wakeTo()`，而是**直接调宿主底层 API**注入消息
     * （`agent.send` / `agent.inject` / `session.append`）—— 那条路径插件感知不到，
     * 于是这一回合被判成「web 回合」，`webTurnSilent` 一开就把回复也静默了。
     * 在注入**之前**调一次本方法，这一回合的正文就照常出站（`turn/end` 自动清）。
     */
    markQqTurn: async (opts?: { reason?: string }): Promise<boolean> => {
      try {
        const sc = String(deps.scope ?? '').trim();
        const pid = String(deps.peerId ?? '').trim();
        if (!sc || !pid) { warn('markQqTurn', new Error('缺少 scope/peerId')); return false; }
        const reg = await import('./session-registry.js').catch(() => undefined);
        if (!reg) return false;
        const m = reg.findManagerByPeer(sc as never, pid);
        const rec = m?.findByPeer(sc as never, pid) as
          | { turnOrigin?: 'qq' | 'external'; interjectLifted?: boolean }
          | undefined;
        if (!rec) { warn('markQqTurn', new Error('该会话没有活跃记录')); return false; }
        rec.turnOrigin = 'qq';
        rec.interjectLifted = false;
        try {
          logger?.debug?.('[ext-caps] markQqTurn: 本回合标记为 QQ 来源' + (opts?.reason ? ' (' + opts.reason + ')' : ''));
        } catch { /* ignore */ }
        return true;
      } catch (err) { warn('markQqTurn', err); return false; }
    },
    setBusySendMode: async (
      mode: 'queue' | 'interject' | null,
      opts?: { scope?: string; peerId?: string; ttlMs?: number; untilTurnEnd?: boolean },
    ): Promise<boolean> => {
      try {
        if (mode !== null && mode !== 'queue' && mode !== 'interject') {
          noteDeliver('setBusySendMode', false, new Error(`mode 非法: ${String(mode)}（只认 'queue' / 'interject' / null）`));
          return false;
        }
        const sc = String(opts?.scope ?? deps.scope ?? '').trim();
        const pid = String(opts?.peerId ?? deps.peerId ?? '').trim();
        if ((sc !== 'group' && sc !== 'c2c') || !pid) {
          noteDeliver('setBusySendMode', false, new Error(`缺少或非法会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
          return false;
        }
        const m = await resolveOwnManager() as {
          setBusySendModeOverride?: (s: string, p: string, md: 'queue' | 'interject' | null, o?: { ttlMs?: number; untilTurnEnd?: boolean; by?: string }) => boolean;
        } | undefined;
        if (!m || typeof m.setBusySendModeOverride !== 'function') {
          noteDeliver('setBusySendMode', false, new Error('找不到本实例的会话管理器'));
          return false;
        }
        const ok = m.setBusySendModeOverride(sc, pid, mode, { ttlMs: opts?.ttlMs, untilTurnEnd: opts?.untilTurnEnd, by: selfNow() });
        if (!ok) noteDeliver('setBusySendMode', false, new Error('参数被拒绝'));
        else {
          try { logger?.info?.(`[ext-caps] ${selfNow()} setBusySendMode ${sc}:${pid} → ${mode ?? '(清除覆盖)'}`); } catch { /* ignore */ }
        }
        return ok;
      } catch (err) { warn('setBusySendMode', err); noteDeliver('setBusySendMode', false, err); return false; }
    },
    getBusySendMode: async (opts?: { scope?: string; peerId?: string }) => {
      try {
        const sc = String(opts?.scope ?? deps.scope ?? '').trim();
        const pid = String(opts?.peerId ?? deps.peerId ?? '').trim();
        if ((sc !== 'group' && sc !== 'c2c') || !pid) {
          noteDeliver('getBusySendMode', false, new Error(`缺少或非法会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
          return undefined;
        }
        const m = await resolveOwnManager() as {
          effectiveBusySendMode?: (s: string, p: string) => {
            mode: 'queue' | 'interject';
            source: 'override' | 'config';
            override?: { expiresAt?: number; untilTurnEnd?: boolean; by?: string };
          };
        } | undefined;
        if (!m || typeof m.effectiveBusySendMode !== 'function') {
          noteDeliver('getBusySendMode', false, new Error('找不到本实例的会话管理器（可能已停用/卸载）'));
          return undefined;
        }
        const r = m.effectiveBusySendMode(sc, pid);
        return {
          mode: r.mode,
          source: r.source,
          expiresAt: r.override?.expiresAt,
          untilTurnEnd: r.override?.untilTurnEnd,
          by: r.override?.by,
        };
      } catch (err) { warn('getBusySendMode', err); noteDeliver('getBusySendMode', false, err); return undefined; }
    },
    /**
     * ★ 按会话标识唤醒：钩子没有"当前消息"，必须显式点名目标。
     *   真正把 `peerId → agent` 解析出来的是宿主注入的 `deps.wakeTo`（见 gateway/bootstrap.ts）；
     *   这里只做参数清洗 + 兜底，永远不抛错。
     */
    wakeTo: async (scope: string, peerId: string, text: string): Promise<boolean> => {
      const t = String(text ?? '').trim();
      const sc = String(scope ?? '').trim();
      const pid = String(peerId ?? '').trim();
      if (!t || !sc || !pid) return false;

      // ① 宿主显式注入的优先（目前只有 hooks / commands 两处注入）
      const fn = deps.wakeTo;
      if (typeof fn === 'function') {
        try { if ((await fn(sc, pid, t)) === true) return true; } catch (err) { warn('wakeTo(deps)', err); }
      }

      // ② 兜底：自己按 peer 找 manager 再注入 —— 与 session_wake 工具同一条路。
      //    ⚠️ 2026-10-25 事故：caps 有六个构造方（tools/commands/hooks/botplay/inbound/outbound），
      //    逐个注入 deps.wakeTo 必然漏（实测 tools 与 commands 都漏了），于是扩展拿到一个
      //    "是函数、但恒返回 false"的 wakeTo，回执还误导成"没找到会话"。
      //    session-registry 是进程内 SessionManager 的唯一真源（settings-host 也用它），
      //    问它最可靠：findManagerByPeer(scope, peerId) → manager.injectToPeer(...)（内部 agent.followup）。
      try {
        const reg = await import('./session-registry.js');
        let m = reg.findManagerByPeer(sc as never, pid);

        if (!m) {
          // ★ 2026-10-25（主人实测）：不只是宿主重启，**空闲一段时间没动静后会话也会被回收**，
          //   活跃表里就没有这条了 → 召回永远失败。所以这里要能自己按 peer 重建会话再注入。
          //   用 getOrCreateByPeerWeb：它内部 manager.getOrCreate(..., {scope,targetId})，
          //   语义是"不开回合、只保证 session log 存在"，正是这种场景要的。
          //   ⚠️ 只在**唯一实例**时自动重建：openid 按 bot 应用隔离，多实例下乱建会落到错号上，
          //      那种情况宁可返回 false 让调用方（伴随扩展）走兜底文案。
          const nss = (reg.listManagerNs?.() ?? []) as string[];
          if (nss.length !== 1) return false;
          const onlyNs = nss[0];
          if (!onlyNs) return false;
          try {
            await reg.getOrCreateByPeerWeb(onlyNs, sc as never, pid, pid);
          } catch (err) { warn('wakeTo(create)', err); }
          m = reg.findManagerByPeer(sc as never, pid);
        }

        if (!m) return false;
        return (await m.injectToPeer(sc as never, pid, t, 'user')) === true;
      } catch (err) { warn('wakeTo(registry)', err); return false; }
    },
    /**
     * ★ 2026-12-18：点名向指定会话即时插话（严格绑定本实例，绝不跨实例；支持可选 `{ asOwner, ownerOpenid }`）。
     */
    interjectTo: async (scope: string, peerId: string, text: string, opts?: InterjectOptions): Promise<boolean> => {
      try {
        const t = String(text ?? '').trim();
        const sc = scope === 'group' || scope === 'c2c' ? scope : '';
        const pid = String(peerId ?? '').trim();
        if (!t || !sc || !pid) {
          noteDeliver('interjectTo', false, new Error(`参数非法 scope=${String(scope)} peerId=${pid || '(空)'} textLen=${t.length}`));
          return false;
        }
        if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
          noteDeliver('interjectTo', false, new Error('网关已热重建或卸载，旧能力包已失效'));
          return false;
        }
        const m = (await resolveOwnManager()) as {
          findByPeer?: (s: 'group' | 'c2c', p: string) => unknown;
          getOrCreate?: (s: 'group' | 'c2c', p: string, sender: string, target: { scope: 'group' | 'c2c'; targetId: string }) => Promise<unknown>;
          getOwners?: () => string[];
          interjectToPeer?: (s: 'group' | 'c2c', p: string, txt: string, src?: string, iOpts?: InterjectOptions) => Promise<boolean>;
          injectToPeer?: (s: 'group' | 'c2c', p: string, txt: string, src?: string) => Promise<boolean>;
        } | undefined;
        if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
          noteDeliver('interjectTo', false, new Error('网关已热重建或卸载，旧能力包已失效'));
          return false;
        }
        if (!m) {
          noteDeliver('interjectTo', false, new Error('找不到本实例的会话管理器（可能已停用/卸载）'));
          return false;
        }
        const liveOwners = typeof m.getOwners === 'function' ? m.getOwners() : deps.owners;
        const ownerRes = resolveInterjectOwner(liveOwners, opts);
        if (!ownerRes.ok) {
          noteDeliver('interjectTo', false, new Error(ownerRes.reason));
          return false;
        }
        if (opts?.asOwner === true && typeof m.interjectToPeer !== 'function') {
          noteDeliver('interjectTo', false, new Error('会话管理器不支持 interjectToPeer，无法以主人身份插话'));
          return false;
        }
        if (typeof m.findByPeer === 'function' && !m.findByPeer(sc, pid) && typeof m.getOrCreate === 'function') {
          try {
            await m.getOrCreate(sc, pid, pid, { scope: sc, targetId: pid });
          } catch (err) {
            warn('interjectTo(create)', err);
            noteDeliver('interjectTo', false, err);
            return false;
          }
          // ★ 2026-12-18（PR #155 复审 Major）：getOrCreate 跨 await 完成后必须重查网关代次，
          //   避免重建期间网关卸载后旧能力包仍继续向旧管理器投递。
          if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
            noteDeliver('interjectTo', false, new Error('会话重建期间网关已热重建或卸载，旧能力包已失效'));
            return false;
          }
        }
        const ok = typeof m.interjectToPeer === 'function'
          ? (await m.interjectToPeer(sc, pid, t, 'user', opts)) === true
          : typeof m.injectToPeer === 'function'
            ? (await m.injectToPeer(sc, pid, t, 'user')) === true
            : false;
        if (!ok) noteDeliver('interjectTo', false, new Error(`投递失败 ${sc}:${pid}`));
        return ok;
      } catch (err) {
        warn('interjectTo', err);
        noteDeliver('interjectTo', false, err);
        return false;
      }
    },
    silentTo: async (scope: string, peerId: string, text: string): Promise<boolean> => {
      let t = '';
      let sc: 'group' | 'c2c' | '' = '';
      let pid = '';
      try {
        t = String(text ?? '').trim();
        sc = scope === 'group' || scope === 'c2c' ? scope : '';
        pid = String(peerId ?? '').trim();
      } catch (err) {
        warn('silentTo(args)', err);
        noteDeliver('silentTo', false, err);
        return false;
      }
      if (!t || !sc || !pid) {
        let scopeDesc = '';
        try { scopeDesc = String(scope ?? ''); } catch { scopeDesc = '(不可序列化)'; }
        noteDeliver('silentTo', false, new Error(`参数非法 scope=${scopeDesc} peerId=${pid || '(空)'}`));
        return false;
      }
      // ① 宿主显式注入的优先（天然绑定当前实例 manager，绝不跨实例串台）
      const fn = deps.silentTo;
      if (typeof fn === 'function') {
        try {
          const ok = (await fn(sc, pid, t)) === true;
          if (!ok) noteDeliver('silentTo', false, new Error(`目标会话不存在或静默注入未成功 (${sc}:${pid})`));
          return ok;
        } catch (err) {
          warn('silentTo(deps)', err);
          noteDeliver('silentTo', false, err);
          return false;
        }
      }
      // ② 兜底：经 session-registry 反查已活跃的会话记录，走 safeAppendUserMessage（回合安全、不唤醒）
      //    多实例隔离（§26.3/§26.4）：指定了 explicitNs 时严格只匹配该 settingsNs（不跨 ns 按 appId 借用其它实例）；
      //    无 explicitNs 时按 appId 匹配；仅剩 dataRoot 且命中多个实例时 fail-closed。
      //    跨代防护：签发本能力包的网关代次若已卸载/热重建，拒绝向后继实例写入。
      if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
        noteDeliver('silentTo', false, new Error('签发本能力包的网关代次已卸载，拒绝跨代静默写入'));
        return false;
      }
      try {
        // 先完成动态导入再查会话记录：确保「查到会话 → 调用 safeAppendUserMessage」之间零 await，防止 /new 换代误写旧会话
        const [reg, hub] = await Promise.all([
          import('./session-registry.js'),
          import('./group-hub.js'),
        ]);
        if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
          noteDeliver('silentTo', false, new Error('签发本能力包的网关代次已卸载，拒绝跨代静默写入'));
          return false;
        }
        let rec: { agent?: unknown } | undefined;
        const explicitNs = String(deps.settingsNs ?? (deps.config as { settingsNs?: unknown } | undefined)?.settingsNs ?? '').trim();
        const rawRoot = String(deps.dataRoot ?? '').trim();
        const wantRoot = rawRoot
          ? (process.platform === 'win32'
            ? rawRoot.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
            : rawRoot.replace(/\/+$/, ''))
          : '';
        const hasIdentity = Boolean(explicitNs || appId || wantRoot);
        if (hasIdentity) {
          if (explicitNs && typeof reg.findRecordByPeerWeb === 'function') {
            rec = reg.findRecordByPeerWeb(explicitNs, sc as never, pid);
          }
          if (!rec) {
            const allMgrs = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
            let ownMgr: (typeof allMgrs)[number] | undefined;
            if (explicitNs) {
              ownMgr = allMgrs.find((m) => String((m as unknown as { settingsNs?: string }).settingsNs ?? '') === explicitNs);
            } else if (appId) {
              ownMgr = allMgrs.find((m) => String((m as unknown as { config?: { appId?: string } }).config?.appId ?? '') === appId);
            } else if (wantRoot) {
              const byRoot = allMgrs.filter((m) => {
                const mAny = m as unknown as { dataRoot?: string };
                if (!mAny.dataRoot) return false;
                const mr = String(mAny.dataRoot).trim();
                const normMr = process.platform === 'win32'
                  ? mr.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
                  : mr.replace(/\/+$/, '');
                return normMr === wantRoot;
              });
              if (byRoot.length === 1) ownMgr = byRoot[0];
            }
            rec = ownMgr?.findByPeer(sc as never, pid);
          }
        } else {
          rec = reg.findManagerByPeer(sc as never, pid)?.findByPeer(sc as never, pid);
        }
        if (!rec?.agent) {
          noteDeliver('silentTo', false, new Error(`未找到活跃会话 (${sc}:${pid})`));
          return false;
        }
        const res = await hub.safeAppendUserMessage(rec.agent as never, t, logger ?? { info() {}, warn() {}, error() {}, debug() {} });
        const ok = res === 'ok';
        if (!ok) noteDeliver('silentTo', false, new Error(`safeAppendUserMessage=${res} (${sc}:${pid})`));
        return ok;
      } catch (err) {
        warn('silentTo(registry)', err);
        noteDeliver('silentTo', false, err);
        return false;
      }
    },
    onGatewayEvent: (
      types: string | string[],
      handler: (eventType: string, data: unknown) => unknown | Promise<unknown>,
    ): (() => void) => {
      if (typeof handler !== 'function') {
        noteDeliver('onGatewayEvent', false, new Error('handler 必须是函数'));
        return () => { /* noop */ };
      }
      const list = Array.isArray(types) ? types : [types];
      if (!list.some((x) => typeof x === 'string' && x.trim().length > 0)) {
        noteDeliver('onGatewayEvent', false, new Error('types 不能为空'));
        return () => { /* noop */ };
      }
      // 两个注册出口共用包装器：回调同步抛错或异步 reject 均写入 ext-deliver.log，同时保留总线异常隔离
      const wrappedHandler = (eventType: string, data: unknown): unknown => {
        try {
          const ret = handler(eventType, data);
          if (ret && typeof (ret as PromiseLike<unknown>).then === 'function') {
            return Promise.resolve(ret).catch((err: unknown) => {
              noteDeliver(`onGatewayEvent:${eventType}`, false, err);
              throw err;
            });
          }
          return ret;
        } catch (err) {
          noteDeliver(`onGatewayEvent:${eventType}`, false, err);
          throw err;
        }
      };
      if (typeof deps.onGatewayEvent === 'function') {
        try {
          return deps.onGatewayEvent(types, wrappedHandler);
        } catch (err) {
          warn('onGatewayEvent(deps)', err);
          noteDeliver('onGatewayEvent', false, err);
          return () => { /* noop */ };
        }
      }
      if (!issuedGwScope.settingsNs && !issuedGwScope.appId && !issuedGwScope.dataRoot) {
        noteDeliver('onGatewayEvent', false, new Error('缺少实例标识（settingsNs/appId/dataRoot），无法订阅网关事件'));
        return () => { /* noop */ };
      }
      if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
        noteDeliver('onGatewayEvent', false, new Error('签发本能力包的网关代次已卸载，拒绝延迟订阅'));
        return () => { /* noop */ };
      }
      try {
        return registerGatewayEventListener(issuedGwScope, types, wrappedHandler, {
          logger,
          label: selfNow() || kind || 'ext',
          ...(issuedGatewayOwner !== undefined ? { ownerToken: issuedGatewayOwner } : {}),
          onReject: (reason) => {
            noteDeliver('onGatewayEvent', false, new Error(reason));
          },
        });
      } catch (err) {
        warn('onGatewayEvent', err);
        noteDeliver('onGatewayEvent', false, err);
        return () => { /* noop */ };
      }
    },
    canAppendSilent: () => canSilentlyAppend(deps.agent?.session),

    // ── 身份 ───────────────────────────────────────────────────────
    user: {
      openid: actorOpenid,
      name: String(deps.actorName ?? ''),
      isOwner: ownerFlag(),
    },
    owners,
    peer: { scope: String(deps.scope ?? ''), peerId: String(deps.peerId ?? '') },
    get channel(): ChannelInfo {
      return resolveChannelInfo(deps.channel, undefined, (err) => {
        noteDeliver('channel', false, err);
      });
    },
    /** ★ 回灌钩子要的「父会话 id」（= `session/event` 的 `session.id`，不是 agent.id） */
    peerSessionId: String(deps.peerSessionId ?? ''),

    log: (...args: unknown[]) => {
      try { logger?.info?.(`[ext:${selfNow()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`); }
      catch { /* ignore */ }
    },

    // ── 内核句柄（遥控器）────────────────────────────────────────────
    kernel: deps.kernel,

    /**
     * 注册自己的 HTTP 路由（2026-10-26）
     *
     * 为什么需要：扩展想用自己的存储（SQLite / 自有 json / 任意目录），
     * 就得有办法把数据交给自己的 UI 卡片。卡片跑在浏览器里，只能走 HTTP。
     *
     * 用法（hooks / tools 里）：
     *   env.registerRoute('GET', '/rows', async ({ query }) => myDb.all(...));
     *   env.registerRoute('POST', '/add', async ({ body }) => { ...; return { ok: true }; });
     *
     * 卡片里：
     *   qqbotExt.api('/rows').then(r => r.data);
     *
     * 实现说明：
     *   · 实际请求走 /api/ext/dispatch?id=<extId>&p=<path>，由 settings-host 派发；
     *   · 返回 { ok:false, ... } 原样透传，其它值包成 { ok:true, data }；
     *   · method 传 '*' 表示任意方法都收；
     *   · 注册表放 globalThis.__qqbotExtRoutes —— settings-host 与扩展是两张模块图，
     *     只有全局变量能跨过去。
     */
    registerRoute: (method: string, path: string, handler: (c: unknown) => unknown, idHint?: string): boolean => {
      try {
        const g = globalThis as unknown as { __qqbotExtRoutes?: Map<string, unknown> };
        if (!g.__qqbotExtRoutes) g.__qqbotExtRoutes = new Map<string, unknown>();
        // ★★ 2026-11-14 修（审查发现：这个接口**从来没成功注册过**）：
        //   原来只从 deps.extId / idHint 取，而全仓库没有任何构造方传 deps.extId，
        //   文档示例也不传 idHint ⇒ extId 恒为空 ⇒ 静默 return false，前端 404 且无日志。
        //   现在回落到扩展自己的 selfName（扩展在 run 里调用时它已经有值），
        //   并把非法字符洗成下划线（settings-host 的 SAFE_ID 只认 [A-Za-z0-9_-]）。
        const rawId = String((deps as { extId?: string }).extId || idHint || selfNow() || '').trim();
        // ★★ 2026-11-14（CodeRabbit）：必须与宿主派发端的 extCfgSafeId **逐字一致**——
        //   那边是「只删非法字符、保留首尾下划线」，我原来「替换成 _ 且去首尾下划线」⇒
        //   注册键与派发键对不上 ⇒ 注册返回 true、派发却查不到处理器。
        const extId = rawId.replace(/[^A-Za-z0-9_-]/g, '');
        if (!extId) {
          // ★ 2026-11-14（CodeRabbit）：logger 调用本身要隔离 —— 它一抛，下面的 noteDeliver 就永远执行不到
          try { logger?.warn?.('[ext-caps] registerRoute 没有可用的扩展 id（selfName/extId/idHint 全空或被清洗成空），路由未注册'); } catch { /* ignore */ }
          noteDeliver('registerRoute', false, new Error('没有可用的扩展 id，路由未注册：' + JSON.stringify(rawId)));
          return false;
        }
        const m = String(method || 'GET').toUpperCase();
        const p = String(path || '/').trim() || '/';
        g.__qqbotExtRoutes.set(extId + '|' + m + '|' + p, handler);
        return true;
      } catch (err) {
        // ★ 2026-11-14（CodeRabbit）：注册异常也要留痕，别只回一个 false
        noteDeliver('registerRoute', false, err);
        return false;
      }
    },

    // ── 入站操控（只有"手上有消息"的那一套会给值）────────────────────
    //    2026-10-12 主人定：这一组也要进能力包 —— 契约是「一套包、五套扩展」，
    //    不能只写公共部分、把入站那一块留在包外面。
    ...(deps.inbound ? { inbound: deps.inbound } : {}),

    // ── 动态热加载本地子模块（解决 tools/lib 等共享模块静态 import 不随热重载刷新的问题）──
    importFresh: async <T = Record<string, unknown>>(modulePath: string): Promise<T> => {
      try {
        const raw = String(modulePath ?? '').trim();
        if (!raw) throw new Error('[ext-caps] importFresh 需要非空本地模块路径');
        let targetPath = raw;
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
          if (!raw.toLowerCase().startsWith('file://')) {
            throw new Error(`[ext-caps] importFresh 仅支持本地文件路径或 file:// URL: ${raw}`);
          }
          targetPath = fileURLToPath(raw);
        } else {
          const baseDir = deps.extFilePath
            ? dirname(deps.extFilePath)
            : (deps.dataRoot ? join(deps.dataRoot, '.qqbot-extensions') : process.cwd());
          targetPath = resolvePath(baseDir, raw);
        }
        const ext = extname(targetPath).toLowerCase();
        if (ext !== '.mjs' && ext !== '.js' && ext !== '.cjs') {
          throw new Error(`[ext-caps] importFresh 仅支持 .mjs / .js / .cjs 文件: ${targetPath}`);
        }
        const st = statSync(targetPath, { bigint: true });
        if (!st.isFile()) {
          throw new Error(`[ext-caps] importFresh 目标不是普通文件: ${targetPath}`);
        }
        if (ext === '.cjs') {
          const req = createRequire(import.meta.url);
          let resolved = targetPath;
          try { resolved = req.resolve(targetPath); } catch { /* 保留原路径交由 req 报准确错误 */ }
          delete req.cache[resolved];
          if (resolved !== targetPath) delete req.cache[targetPath];
          return req(resolved) as T;
        }
        if (ext === '.js') {
          // 若目录未声明 "type": "module"，Node 会按 CommonJS 加载 .js，
          // 仅变更动态 import URL 无法刷新 require.cache；先清理缓存（对真 ESM .js 为无害空操作）。
          try {
            const req = createRequire(import.meta.url);
            const resolved = req.resolve(targetPath);
            delete req.cache[resolved];
          } catch { /* ESM 或尚未进入 CJS 缓存，忽略 */ }
        }
        const ver = `${st.mtimeNs}_${st.size}`;
        return await import(`${pathToFileURL(targetPath).href}?v=${ver}`) as T;
      } catch (err) {
        noteDeliver('importFresh', false, err);
        throw err;
      }
    },

    // ── 宿主自重启（复用内置 /bot-restart 的实现，别自己 spawn）──────
    restart: (opts?: { requireOwner?: boolean; delayMs?: number }): boolean => {
      const requireOwner = opts?.requireOwner !== false;   // 默认：仅主人
      const isOwner = ownerFlag();
      if (requireOwner && !isOwner) {
        try { logger?.warn?.(`[ext-caps] ${selfNow()} restart 被拒：仅主人可触发（想放开就传 { requireOwner: false }）`); }
        catch { /* ignore */ }
        noteDeliver('restart', false, new Error(`仅主人可触发（actor=${actorOpenid || '(未知)'}）`));
        return false;
      }
      try {
        logger?.warn?.(`[ext-caps] ${selfNow()} 触发了宿主自重启（owner=${isOwner} actor=${actorOpenid || '(未知)'}）`);
      } catch { /* ignore */ }
      return (deps.restartImpl ?? selfRestart)(opts?.delayMs);
    },
  };
}
