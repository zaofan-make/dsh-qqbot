/**
 * ext-inbound.ts — 入站中间件扩展点（2026-10-12，第五套用户扩展）
 *
 * ── 它是什么 ───────────────────────────────────────────────────────────────
 * 前四套扩展里，没有一套能**影响入站消息本身**：
 *   · `commands/`（用户敲命令）、`tools/`（LLM 调工具）、`botplay/`（有人点卡片）都要"有人触发"；
 *   · `hooks/` 只在**启动时跑一次**，那时消息还没来。
 * 可有些规则必须**每条入站消息都过一遍**，而且要能左右这条消息的命运：
 *   "这个人在禁言名单里 → 整条别进来"、"这条先过一层敏感词改写"、"求助关键词来了必须叫醒她"、
 *   "这条虽然 @ 了我，但它是引用子会话转发 → 别当 @ 处理"。
 * 于是有了这一套 —— 放在 `{dataRoot}/.qqbot-extensions/inbound/*.mjs`。
 *
 * ── 两个挂点（2026-10-12 扩成两个；位置是硬要求，别挪）─────────────────────
 *
 * ```
 * … → quoteRef → ★onInbound（早）★ → 引用图预取 → 群历史缓冲 → 表情/台账
 *   → mentionGate（@ 门控）→ ★默认导出 / onDecide（晚，原有）★
 *   → contentSanitizer → debounce（延迟聚合）→ 命令 → 冷却 → 并发合并 → envelope → AI
 * ```
 *
 * | | **早：`onInbound`** | **晚：`onDecide` / `export default`** |
 * |---|---|---|
 * | 链上位置 | quoteRef 之后、**记群历史之前** | mentionGate 之后、contentSanitizer 之前 |
 * | 读得到 | `ctx.message` / `ctx.state.quote` / `ctx.platform.mentioned` | 上面这些 **+ `ctx.state.mention`**（门控判定） |
 * | 做得了 | **消灭**（不进历史/不进上下文/不占冷却）、**改写**（历史里就是改后文本）、**强制入站**、查/写禁言名单 | **覆盖 @ 判定**（`ctx.decide`）、改写、强制入站、查/写禁言名单 |
 * | 做不了 | `ctx.decide`（`ctx.state.mention` 还没写出来）；除"不调 next()"外没有别的拦截手段 | **消灭**（群历史已经记了；`ctx.annihilate` 会明确拒绝并告警） |
 *
 * 一个文件可以**同时导出两个挂点**（互不影响）；只导出默认导出 = 旧契约，语义等同 `onDecide`。
 *
 * ```js
 * // {dataRoot}/.qqbot-extensions/inbound/my-rule.mjs
 * export async function onInbound(ctx, next) {   // 早：消灭/改写/强制入站/查禁言
 *   if (isSpam(ctx.text)) { ctx.annihilate({ reason: '广告' }); return; }   // 不调 next = 整条消失
 *   ctx.rewrite({ text: ctx.text.replace(/敏感词/g, '***') });               // 记历史之前生效
 *   return next();
 * }
 * export default async function onDecide(ctx, next) {  // 晚：@ 覆盖（原有契约，语义一个字没变）
 *   if (ctx.state?.mention?.wasMentioned === true && isChildSessionQuote(ctx.state.quote?.text)) {
 *     ctx.decide({ mention: 'ignore', reason: '引用子会话转发' });
 *   }
 *   return next();
 * }
 * export function dispose() { … }   // 可选：插件卸载时清理（本模块起了定时器/监听才需要）
 * ```
 * 也接受 `export const onInbound = …` / `export const middleware = …` / `export async function middleware(ctx, next) {}` /
 * `export default { name, onInbound, onDecide, middleware, dispose }`；`name` 只用于日志展示。
 *
 * ── 与 `hooks/` 的区别（最容易混的一处）──────────────────────────────────
 *   · `hooks/`  = **启动时跑一次**（没人触发也跑），给它的是 `env`，管"起定时器/注册监听/恢复任务"；
 *   · `inbound/` = **每条入站消息都过一遍**，给它的是 `(ctx, next)`，管"这条消息怎么处理"。
 *   两者不通用：入站扩展写成 `run(env)` 不会被装载，钩子写成 `(ctx, next)` 也不会被装载。
 *
 * ── 动作 API（用户看到的就是这些；实现在 features/ext-inbound-context.ts）──
 * ```js
 * // 消息维（早挂点）：消灭 / 改写 / 强制入站
 * ctx.annihilate({ reason })   // 消灭：不进历史、不进上下文、不占冷却（内部=不 next）
 * ctx.rewrite({ text, reason })// 替换文本（早挂点在记历史之前 ⇒ 群历史里也是改后文本）
 * ctx.forceWake({ reason })    // 强制入站：跳过价值评分/@门控/冷却等一切"值不值得回"的判断
 * // 消息维（晚挂点）：ctx.decide({ mention: 'ignore' | 'force', reason }) —— 覆盖 @ 判定
 * // 用户维（两个挂点都能用）：ctx.muteUser({ id?, minutes, reason }) / ctx.unmuteUser({ id? })
 * //                          ctx.isMuted(id?) / ctx.mutedUsers()（带剩余时间；minutes<=0 = 永久）
 * // 通用：ctx.text / ctx.scope / ctx.sender / ctx.senderName / ctx.isOwner / ctx.groupId / ctx.mentions
 * //       ctx.quoted({text,fromSelf}) / ctx.platform({mentioned}) / ctx.logger / ctx.dataRoot
 * //       ctx.kv.get(key) / ctx.kv.set(key, value)   ← 每个扩展自己的持久化
 * ```
 * 每个动作**内部 try/catch，任何情况下都不抛到链上**；出错只 warn 并返回 false。
 *
 * ── 铁律（都是"绝不能因为用户脚本坏了就吞消息"派生出来的）──────────────────
 *  ① **单扩展隔离**：每个扩展独立 try/catch，抛错只 `warn` 并**继续往下走**（该消息照常派发给 AI）；
 *  ② **next() 一定被 await**：扩展忘了 await，引擎替它 await —— 否则下游没跑完，中间件链的顺序保证就断了；
 *  ③ **next() 幂等**：扩展误调两次只算第一次（SDK 的 `next() called multiple times` 会直接炸整条链）；
 *  ④ **消灭 = 不调 next()**：早挂点里置位 `annihilate` 后，**即便又调了 next() 也不再往下走**
 *     （链停在这里 ⇒ 连群历史都不会记）；
 *  ⑤ **目录缺失/为空完全安静**：不报错、不打日志（这是最常见的正常状态）；
 *  ⑥ 只扫**根下直接子文件**、扩展名 `.js/.mjs/.cjs`、按文件名排序、`?v=<mtime>` 做 cache-bust
 *     —— 全部与 `hooks/`、`tools/` 的既有约定一致（`.state/` 这类子目录不会被当扩展装载）。
 *
 * ── 四条保命件（实现在 ext-inbound-context.ts + ext-inbound-state.ts）──────
 *   · **白名单最高优先**：主人（`config.groupAdmin.owners`）永不可被消灭/静默 ——
 *     拒执行 + warn + 消息照常放行（`annihilate`/`muteUser` 都拦）。
 *     ⚠️ 光"拒绝动作"不够：扩展最常见的写法是 `if (该消灭) { ctx.annihilate(); return; }`，
 *     那个 `return`（=不调 next）仍然会把链停住 ⇒ **引擎会替它放行**（见下"兜底放行"）。
 *   · **强唤醒优先于静默**：`forceWake` 不被 `annihilate` 以外的东西抵消（顺序由扩展自己排，
 *     文档里写明"求助关键词判断要写在黑名单判断之前"）；
 *   · **熔断**：按扩展统计消灭/静默密度（比例 >50% 或 10s 内 >20 次），异常就**停用该扩展的破坏性动作**
 *     并 logger.warn（带扩展名与原因）—— 消息照常放行（同样靠"兜底放行"落地）；
 *   · **审计 + 可撤销**：每个动作一行 `{dataRoot}/.qqbot-extensions/inbound/.state/audit.jsonl`
 *     （时间/扩展名/动作/目标/原因/**截断后的**文本摘要，512KB 轮转），`muteUser` 能 `unmuteUser`。
 *
 * ── 兜底放行（让上面两条承诺真的成立）──────────────────────────────────────
 * 扩展**既没调 next()、也没有一次成功的消灭**时，引擎分两种情形处理：
 *   ① 它请求过消灭但**被拒**（发送者是主人 / 已熔断 / 挂在晚挂点）⇒ **替它放行** + warn；
 *   ② 发送者是**主人**且这次没有成功的消灭 ⇒ **替它放行** + warn（白名单最高优先）。
 * 其余情况（普通群友、扩展自己有意 `return`）保持老契约：**链停在这里**（这条消息不进后续任何环节）。
 *
 * ── 装载时机 / 热重载 ─────────────────────────────────────────────────────
 *   启动（网关 bootstrap → setupMiddlewares）时扫描装载，**至少重启生效**；
 *   另外 `SessionManager.reloadAllChannelTools()`（= `/tools-reload`、`tools_reload` 工具）
 *   会经 `features/ext-reload.ts` 顺带重扫一次 → **不重启也能生效**（挂载点是个读可变列表的代理，
 *   换代只是换内容，不用重挂中间件）。每次装载都**复位该扩展的熔断记录**（熔断的恢复通道）。
 */
import { readFileSync, statSync } from 'node:fs';
import { scanExtFiles } from './ext-packs.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Middleware, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.js';
import { EXT_INBOUND_SUBDIR } from './extension-store.js';
import { registerExtInboundReloader } from './ext-reload.js';
import {
  bindExtensionContext,
  enterExtension,
  ensureExtSession,
  sessionOf,
  type ExtCtxSession,
  type ExtRunEnv,
} from './ext-inbound-context.js';
import { noteParticipation, resetBreaker, upgradeLastParticipation } from './ext-inbound-state.js';
import { destructiveCountOf } from './ext-inbound-context.js';
import type { SegmentSnapshot } from './segment-ledger.js';
import type { ChannelInfoOrProvider } from './channel-capabilities.js';

/** 扩展文件允许的扩展名（与 extension-store 的 ALLOWED_EXT 同款） */
const ALLOWED_EXT = new Set(['.js', '.mjs', '.cjs']);

/** 一个已装载的入站扩展 */
export interface InboundExtension {
  /** 文件名（含扩展名），日志与诊断用 */
  file: string;
  /** 绝对路径 */
  path: string;
  /** 展示名：模块导出的 `name` 优先，否则去扩展名的文件名 */
  name: string;
  /** **晚**挂点（onDecide / 默认导出 / middleware）—— 与 `bot.use(mw)` 同一个签名 */
  middleware: Middleware;
  /** **早**挂点（onInbound）—— 可选；没有就是纯晚挂点扩展 */
  onInbound?: Middleware;
  /**
   * **唤醒前**挂点（onWake / `phase: 'wakeStart'`）—— 可选（2026-11-30 新增）。
   * 在 `captureSegment()` 之后、`agent.followup()` 之前跑：此刻"这段消息"已定格、回合还没开始。
   */
  onWake?: WakeHook;
  /** 可选：模块导出的 `dispose()`，插件卸载时调用 */
  dispose?: () => unknown;
  /** 本扩展是否实际支持消费私聊菜单 `no_wake` 静默开关（装载时判定，供 Bot ready 自动铺设前确认） */
  supportsNoWake?: boolean;
  /** 可选：运行时检查该 `no_wake` 消费者当前是否处于启用状态（如 switch-watch.json 的 enabled:false） */
  isNoWakeActive?: () => boolean;
}

/** 一次装载的汇总 */
export interface InboundLoadResult {
  /** 形状合法、已装载的扩展数 */
  total: number;
  /** 形状不合法（没有中间件）或 import 就炸，被跳过的数 */
  skipped: number;
  /** 装载到的**晚**挂点中间件，按文件名升序（直接交给 {@link runInboundExtensions}） */
  middleware: Middleware[];
  /** 装载到的**早**挂点中间件，按文件名升序（直接交给 {@link runEarlyInboundExtensions}） */
  early: Middleware[];
  /** 明细（诊断用） */
  extensions: InboundExtension[];
  /** 目录里被发现、扩展名合法的文件名（升序） */
  files: string[];
}

/** `loadInboundExtensions` 的入参 */
export interface LoadInboundOptions {
  dataRoot: string;
  logger: Logger;
}

/** 运行器入参：动作 API 需要的环境（缺 dataRoot 时名单/kv/审计一律降级为空操作，绝不往相对路径写盘） */
export interface ExtRunOptions {
  /** 数据根（状态文件 + 审计落它下面） */
  dataRoot?: string;
  /** 主人 openid 白名单（`config.groupAdmin.owners`）—— 白名单最高优先靠它 */
  owners?: string[];
  /** bot 的 appId（`ctx.platform.mentioned` 的内容兜底扫描用，与 SDK mentionGate 同款判据） */
  appId?: string;
    /** ★ 2026-12-14：本实例的 settingsNs（扩展读写群守则要用它，否则会串到默认实例） */
    settingsNs?: string;

  // ── ★ 2026-10-12 主人定「能力面对齐」：统一能力包（features/ext-capabilities.ts）的输入 ──
  //    入站扩展要和另外四套（自定义命令 / 扩展工具 / botplay 卡片 / 启动钩子）拿到**同一套**
  //    能力（store / api() / markdown / appendSilent / user / kernel …，见 docs/USER-GUIDE.md
  //    §「统一能力包」）。这几项由挂载点（gateway/middleware-setup.ts）喂进来；
  //    缺哪个，对应能力就优雅降级（返回 false），**绝不抛**，不影响入站主链。
  /** 当前会话的发送器（发消息/发富媒体用） */
  sender?: unknown;
  /** 当前这条消息的回复目标（被动回复优先） */
  replyTarget?: unknown;
  /** bot 密钥（`api()` 自建 token 兜底） */
  appSecret?: string;
  /** 带 token 的官方 API 调用（挂载点取 `manager.groupAdmin.apiCall`） */
  apiCall?: unknown;
  /** 插件自己的 cordis Context → 能力包里的 `kernel`（"遥控器"） */
  kernel?: unknown;
  /** 当前渠道信息或其动态探测提供器（注入到 `ctx.channel` / `ctx.caps.channel`） */
  channel?: ChannelInfoOrProvider;
  /** `silentInto` 用：把"这条消息所属会话的宿主 agent"解析出来 */
  resolveAgent?: (ctx: MiddlewareContext) => unknown;
  /**
   * ★ 2026-11-30：**切当前会话的权限档**（与 `/perm` 同一条底层调用）。
   * 挂载点用 `manager.switchPermissionPreset(scope, peerId, name)` 实现并在闭包里绑定坐标，
   * 扩展只管传档名（`read-only` / `workspace-write` / `danger-full-access`）。
   */
  switchPermissionPreset?: (preset: string) => Promise<{ ok: boolean; msg: string }>;
}

/** 入站扩展目录（相对数据根） */
export function inboundExtensionsDir(dataRoot: string): string {
  return join(dataRoot, EXT_INBOUND_SUBDIR);
}

/**
 * 当前装载的那一批（热重载时整体替换）。
 * ⚠️ 挂载点（middleware-setup）持有的是**自己的**可变数组，换代时内容被换掉；
 *    这里这份只是给诊断/dispose 用。
 */

/**
 * 卸载时要清理的扩展，**按中间件函数身份去重**（Map key = middleware）。
 * 为什么要去重、且要留住旧版：热重载后同一个文件会产生**新的模块对象**（`?v=<mtime>`），
 * 旧版模块若起过定时器/监听，也得有人来收 —— 但同一个模块被重复装载（多实例/重复重载）
 * 不该 dispose 两次，所以用模块内稳定的中间件函数引用当身份。
 */
// ★★ 2026-11-14 修（CodeRabbit）：`known` / `loaded` 原来是**模块级全局** ——
//   同进程两个机器人时，dispose 实例 A 会把实例 B 的扩展一起 dispose 掉（B 还在跑！），
//   诊断计数也是两份混在一起。改成按 dataRoot 分桶，各实例只动自己那一桶。
const knownByRoot = new Map<string, Map<unknown, InboundExtension>>();
const loadedByRoot = new Map<string, InboundExtension[]>();

/** 归一化 dataRoot 作桶 key：反斜杠/大小写只在 Windows 折叠 */
function ik(dataRoot: string | undefined): string {
  const raw = String(dataRoot || "");
  if (process.platform !== "win32") return raw.replace(/\/+$/, "");
  return raw.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 取（必要时建）某实例的 known 桶 */
function knownOf(dataRoot: string | undefined): Map<unknown, InboundExtension> {
  const k = ik(dataRoot);
  let m = knownByRoot.get(k);
  if (!m) { m = new Map<unknown, InboundExtension>(); knownByRoot.set(k, m); }
  return m;
}

/** 装载结果为空时的返回值（每次新建，避免调用方互相污染） */
function emptyResult(files: string[] = []): InboundLoadResult {
  return { total: 0, skipped: 0, middleware: [], early: [], extensions: [], files };
}

/** 挑第一个是函数的候选当 dispose（模块具名导出优先于 default 上的属性） */
function pickDispose(...cands: unknown[]): (() => unknown) | undefined {
  for (const c of cands) {
    if (typeof c === 'function') return c as () => unknown;
  }
  return undefined;
}

/** 挑第一个是函数的候选当挂点（用于"具名导出优先，其次对象属性"这类归一化） */
function pickFn(...cands: unknown[]): Middleware | undefined {
  for (const c of cands) {
    if (typeof c === 'function') return c as Middleware;
  }
  return undefined;
}

/**
 * 这次唤醒**是谁发起的**（`WakeContext.origin`，2026-11-30 加）。
 *
 * 为什么要区分（审查抓出来的真 bug）：`captureSegment()` 定格的是**当前 pending 段**，
 * 而定时任务/合成消息也走 `handleInbound` ⇒ 段里可能真的有"没叫醒她的群友聊天"。
 * 若把这种段当"真人这一回合的现场"，定时任务就会被按路人的话降权（实测可复现）。
 *
 *   · `'message'`   —— 真人 QQ 消息唤醒（唯一一种"段内容 = 本回合现场"的来源）；
 *   · `'scheduled'` —— 定时任务（`features/scheduler.ts` 伪造入站，`senderId='master'`、**没有 message_id**）；
 *   · `'synthetic'` —— 插件自己合成的消息（`debounce.injectSynthetic` 等，同样没有真实 message_id）。
 */
export type WakeOrigin = 'message' | 'scheduled' | 'synthetic';

/**
 * ★★★ 第三个挂点：**唤醒前那一刻**（`phase: 'wakeStart'`，2026-11-30 主人定）★★★
 *
 * ── 为什么要它（三个挂点的时间轴）──────────────────────────────────────────
 * ```
 * 每条消息入站
 *   → ★ onInbound（早）   ← 还不知道会不会唤醒（门控/冷却/评分/debounce 全没跑）
 *   → mentionGate → ★ onDecide（晚）  ← 只知道"@ 没 @"，后面还有 debounce/冷却/评分
 *   → debounce → 冷却 → 价值评分 → 【这里才决定唤醒】→ captureSegment → ★ onWake ★
 *   → agent.followup()   ← AI 回合真的开始
 * ```
 * 前两个挂点都**早于"是否唤醒"这个终局**，所以「这条会不会叫醒她」它们看不到、也不该猜。
 * `onWake` 是**唯一**站在"这一刻之前"的位置：此刻这段消息已经定格、agent 还没启动。
 *
 * ── 能拿到的（都是真的，不是猜测）──────────────────────────────────────────
 *   · `segment` —— **刚定格的那一段**（含触发唤醒那条）：`hasOwner` / `ownerCount` /
 *     `items[].t`（毫秒时间戳，算"隔了多久"就靠它）。与 `caps.prevSegment()` 同一份数据，
 *     但这里**不用自己去查、也不会滞后一拍**。
 *   · `isOwner` —— 触发唤醒那条是不是主人发的。
 *   · `switchPermissionPreset()` —— 切当前会话权限档（已绑定 scope+peerId）。
 *
 * ── 纪律（照抄出站 `turnEnd` 的教训）──────────────────────────────────────
 *   ① **不能让扩展拖慢回合**：整批共享 {@link DEFAULT_WAKE_TIMEOUT_MS} 预算，超时只告警；
 *   ② **异常一律吞掉**（只 warn）：钩子坏了绝不许影响唤醒本身；
 *   ③ **回合中插话不跑**（那走 `agent.inject`，不是新回合）；
 *   ④ 只跑**显式导出了 `onWake`** 的扩展 —— 老扩展一个字节都不用改。
 */
export interface WakeContext {
  /** 数据根（扩展读自己的设置文件用；空串 = 拿不到，别拿它拼相对路径） */
  dataRoot: string;
  /** 刚定格的那一段（含触发唤醒的那条消息） */
  segment: SegmentSnapshot;
  scope: 'group' | 'c2c';
  /** 会话坐标（群 openid / 用户 openid） */
  peerId: string;
  /** 触发唤醒那条的 message_id / 发送者 openid */
  messageId: string;
  senderId: string;
  /** 触发唤醒那条是不是**主人**发的 */
  isOwner: boolean;
  /**
   * 主人 openid 白名单（`config.groupAdmin.owners`）。
   *
   * 为什么必须给：`isOwner` 只说"**触发唤醒那条**是不是主人"，而这里最典型的用法是
   * 「**这一段**里主人说过话吗」—— 那要自己拿 `segment.items[].s` 去比，没有这份名单只能靠猜。
   */
  owners: string[];
  /** 这条唤醒走的哪条路：正常 followup / nothink 兜底 followup（都算"新回合"） */
  path: 'followup' | 'nothink-followup';
  /**
   * 这次唤醒**是谁发起的**（见 {@link WakeOrigin}）。
   *
   * ⚠️ **判"这一段里谁在场"之前先看它**：只有 `'message'` 才代表"段内容 = 本回合现场"。
   * `'scheduled'` / `'synthetic'` 的段里可能混着**从来没叫醒过她的群友闲聊**，
   * 拿它当判据会把定时任务按路人的话降权（2026-11-30 审查实测）。
   */
  origin: WakeOrigin;
  /**
   * ★ **本会话此刻还有没有活**（2026-12-01，主人实测后要求）。
   *
   * ## 为什么必须有它
   *
   * 切权限档在 DSH 底层 = 往会话追加 `sandbox/mode` 事件，而**有两处消费者会当场炸**：
   *
   * | 消费者 | 触发条件 | 后果 |
   * |---|---|---|
   * | `dsh-ptc-runtime-node` | sandbox 模式一变 | **abort 正在跑的 PTC 程序**（`workflow` 就是这么死的：`workflow execution failed (abort): sandbox mode changed`） |
   * | `dsh-terminal-bash` | 本会话有活跃 pty | **同步抛错**：`cannot change sandbox mode … while persistent terminal sessions are open` |
   *
   * 而且 `permissionPresets.apply()` 是**先 append `permission/preset`、再 setSandboxMode** ——
   * 一旦后者抛错，就会出现「会话记录说是 read-only，sandbox 实际还是全权」的**半切换状态**（比不切更糟，且看不出来）。
   *
   * ⇒ 扩展想切权限，**先看这里**：任何一项非零/非假就本轮别切。
   *
   * 查不到（服务没装 / 拿不到 agent）时**全部为 0/false** —— 那是 fail-open：
   * 既然宿主没装那些服务，也就没有那些守卫会因为切模式而炸。
   */
  busy?: WakeBusy;
  /** 当前会话的权限档名（拿不到 = 空串）。用它避免"已经是这档还反复切" */
  currentPermissionPreset(): string;
  /** 切当前会话权限档（`read-only` / `workspace-write` / `danger-full-access`）；失败返回 `{ok:false,msg}` 不抛 */
  switchPermissionPreset(preset: string): Promise<{ ok: boolean; msg: string }>;
  logger: Logger;
}

/** 本会话的"活跃工作"快照（见 {@link WakeContext.busy}） */
export interface WakeBusy {
  /** 有活跃的**持久终端**（pty）—— 切 sandbox 模式会**同步抛错**，这是最硬的一条 */
  pty: boolean;
  /** 有几个 `status === 'running'` 的后台任务（含 `run_in_background` 的 workflow）—— 切模式会被 abort */
  jobs: number;
  /** 有几个 `activity === 'running'` 的子代理 —— 同上（它们可能挂在同一个 runtime 上） */
  children: number;
  /** 一句话说明（给日志用，如 `pty+2jobs`）；全空则空串 */
  reason: string;
}

/** `onWake` 的签名（同步/异步都行，返回值丢弃） */
export type WakeHook = (wake: WakeContext) => unknown;

/** 整批 onWake 的默认预算（ms）—— 这是**阻塞在唤醒前**的路径，宁可跳过也不能拖慢回合 */
export const DEFAULT_WAKE_TIMEOUT_MS = 1500;

/** 挑第一个是函数的候选当 onWake（放宽签名：不是 middleware，不吃 next） */
function pickWakeFn(...cands: unknown[]): WakeHook | undefined {
  for (const c of cands) {
    if (typeof c === 'function') return c as WakeHook;
  }
  return undefined;
}

/** 只导出早挂点时的占位晚挂点（直接放行；也保证 `middleware` 字段永远是函数） */
const passThrough: Middleware = async (_ctx, next) => { await next(); };

/**
 * 把一个动态 import 的结果归一化成入站扩展。
 *
 * 早挂点（可选）：具名 `onInbound` / 对象默认导出的 `onInbound`
 * 晚挂点（二者必有其一）：
 *   具名 `onDecide` > **裸函数默认导出**（旧契约） > 对象默认导出的 `onDecide` > 对象默认导出的 `middleware` > 具名 `middleware`
 *   ⚠️ `export default async (ctx,next)=>{}` **语义等同 `onDecide`**（既有的示例与用户契约一个字没变）。
 *
 * 返回 null = 形状不合法（两个挂点一个都没有），由调用方按"跳过"记账（只告警）。
 */
function normalizeInbound(mod: unknown, file: string, abs: string, logger: Logger): InboundExtension | null {
  try {
    const raw = mod as {
      default?: unknown;
      middleware?: unknown;
      onInbound?: unknown;
      onDecide?: unknown;
      onWake?: unknown;
      name?: unknown;
      dispose?: unknown;
    };
    const dflt = raw?.default;
    const dfltObj = typeof dflt === 'object' && dflt !== null ? (dflt as Record<string, unknown>) : undefined;
    // ⚠️ 名字只从**对象** default 上取：`export default function () {}` 的函数名会被规范设成 "default"，
    //    直接拿 dflt.name 会得到字面量 "default"（ext-hooks 也是这么绕开的）。
    const name = String(dfltObj?.name ?? raw?.name ?? '').trim() || file.replace(/\.(mjs?|cjs)$/i, '');

    // 早挂点：具名导出优先，其次对象默认导出上的属性
    const onInbound = pickFn(raw?.onInbound, dfltObj?.onInbound);
    // 唤醒前挂点：具名导出优先，其次对象默认导出上的属性（不吃 next，签名与另外两个不同）
    const onWake = pickWakeFn(raw?.onWake, dfltObj?.onWake);
    // 晚挂点
    const middleware = pickFn(
      raw?.onDecide,
      typeof dflt === 'function' ? dflt : undefined,
      dfltObj?.onDecide,
      dfltObj?.middleware,
      raw?.middleware,
    );

    if (!middleware && !onInbound && !onWake) {
      logger.warn(
        `[ext-inbound] ${file}: 没找到中间件 —— 需 \`export default async (ctx, next) => {…}\`、` +
        '`export async function onDecide(…)`、`export async function onInbound(…)` ' +
        '或 `export async function onWake(wake)`，已跳过',
      );
      return null;
    }
    // 只导出早挂点时补一个直通的晚挂点（引擎两处都跑，行为等价"没有晚挂点"）
    const dispose = pickDispose(dfltObj?.dispose, raw?.dispose);
    return {
      file, path: abs, name,
      middleware: middleware ?? passThrough,
      ...(onInbound ? { onInbound } : {}),
      ...(onWake ? { onWake } : {}),
      ...(dispose ? { dispose } : {}),
    };
  } catch (err) {
    logger.warn(`[ext-inbound] ${file}: 归一化失败 ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 文件版本号（mtime，秒级取整）—— 与 extension-store / ext-hooks 同款纪律，别改回时间戳 */
function fileVersion(p: string): string {
  try {
    return String(Math.floor(statSync(p).mtimeMs));
  } catch {
    return String(Date.now());
  }
}

/**
 * 扫描 `{dataRoot}/.qqbot-extensions/inbound/*.mjs` 并装载。
 *
 * 目录不存在 / 为空 → 返回空结果，**不打任何日志**。
 * 单个文件 import 失败或形状不合法 → 只记 `warn`，继续下一个；本函数**永不抛出**。
 * 重新调用 = 热重载：`loaded` 被整体替换成新一批（旧版模块留给 dispose 收尾），
 * 并**复位每个文件的熔断记录**（这是文档写明的熔断恢复通道）。
 */
export async function loadInboundExtensions(opts: LoadInboundOptions): Promise<InboundLoadResult> {
  const { dataRoot, logger } = opts;

  // ★ 2026-10-24：内置目录 + 所有扩展包（只取直接子文件）
  const hits = scanExtFiles(dataRoot, 'inbound', ALLOWED_EXT);
  if (hits.length === 0) {
    loadedByRoot.set(ik(dataRoot), []);
    return emptyResult();
  }
  const files = hits.map((h) => h.name);

  const result = emptyResult(files);
  for (const hit of hits) {
    const f = hit.name;
    const abs = hit.abs;
    try {
      // Windows 绝对路径必须转 file:// URL；cache-bust 用 mtime（改了才重新 import，别改回时间戳）
      const url = pathToFileURL(abs).href + `?v=${fileVersion(abs)}`;
      const mod = await import(url);
      const ext = normalizeInbound(mod, f, abs, logger);
      if (!ext) {
        result.skipped += 1;
        continue;
      }
      // 判定本已装载入站扩展是否具备消费 `no_wake` 静默开关的能力（显式 capabilities 声明优先，兼容源码检测）
      const modCaps = (mod as { capabilities?: unknown; default?: { capabilities?: unknown } })?.capabilities
        ?? (mod as { default?: { capabilities?: unknown } })?.default?.capabilities;
      if (Array.isArray(modCaps) && modCaps.includes('no_wake')) {
        ext.supportsNoWake = true;
      } else if (ext.onInbound) {
        try {
          const src = readFileSync(abs, 'utf8');
          ext.supportsNoWake = src.includes('no_wake') && src.includes('silentOnly');
        } catch {
          ext.supportsNoWake = false;
        }
      }
      const enabledProbe = (mod as { isNoWakeEnabled?: unknown; default?: { isNoWakeEnabled?: unknown } })?.isNoWakeEnabled
        ?? (mod as { default?: { isNoWakeEnabled?: unknown } })?.default?.isNoWakeEnabled;
      if (typeof enabledProbe === 'function') {
        ext.isNoWakeActive = () => {
          try { return (enabledProbe as () => unknown)() === true; } catch { return false; }
        };
      }
      result.total += 1;
      result.extensions.push(ext);
      result.middleware.push(ext.middleware);
      if (ext.onInbound) result.early.push(ext.onInbound);
      // 装载 = 熔断复位（改文件后 /tools-reload 就是文档里的"恢复通道"）
      // ★★ 2026-11-14 修（审查发现）：熔断 key 用**绝对路径**而不是文件名 ——
      //   两个目录下的同名扩展（各自 pack 里的 breaker.mjs）原本共享一份熔断计数：
      //   A 被熔断会连带停掉 B 的消灭/静默能力，诊断里还看不出是谁。
      resetBreaker(ext.path || ext.file);
      // 身份 = **模块绝对路径 + 文件版本**（2026-11-30 CodeRabbit #104 两轮修）
      //
      // 为什么不能再用中间件函数引用：只导出 `onWake`（或只导出 `onInbound`）的扩展，
      // 其 `middleware` 都指向**同一个** `passThrough` 占位函数 ⇒ Map 里只记得下第一个，
      // 第二个的 `dispose()` 永远不会被调用（它注册的计时器/监听器留在进程里）。
      //
      // 为什么还要带 `?v=mtime`：只按路径的话，**热重载后新版本**的登记会被
      // `if (!km.has(key))` 跳过（同路径的旧版本已占位）⇒ 新版 `dispose()` 永远不被调用。
      // 与 loader 里动态 import 的 URL 用同一套版本号（`fileVersion`），语义一致。
      // （与基线一致：重载时**不**立刻释放旧版本，旧版本的 dispose 仍会在卸载时执行。）
      {
        const km = knownOf(dataRoot);
        const key = `${ext.path || ext.file}?v=${fileVersion(abs)}`;
        if (!km.has(key)) km.set(key, ext);
      }
    } catch (err) {
      result.skipped += 1;
      logger.warn(`[ext-inbound] ✗ ${f} 装载失败(已跳过, 不影响其它入站扩展): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  loadedByRoot.set(ik(dataRoot), result.extensions);
  if (result.total > 0) {
    const earlyCount = result.extensions.filter((e) => e.onInbound).length;
    logger.info(
      `[ext-inbound] 已装载 ${result.total} 个入站中间件: ${result.extensions.map((e) => e.name).join(', ')}` +
      (earlyCount > 0 ? `（其中 ${earlyCount} 个含早挂点 onInbound）` : '') +
      (result.skipped > 0 ? `（跳过 ${result.skipped} 个）` : ''),
    );
  }
  return result;
}

/** 运行器环境（缺 dataRoot 时动作 API 的名单/kv/审计一律降级为空操作，绝不往相对路径写盘） */
function runEnvOf(opts: ExtRunOptions | undefined, logger: Logger): ExtRunEnv {
  return {
    dataRoot: String(opts?.dataRoot ?? ''),
    owners: Array.isArray(opts?.owners) ? opts.owners.map(String) : [],
    logger,
    ...(opts?.appId ? { appId: String(opts.appId) } : {}),
    // ★ 2026-10-12 能力面对齐：统一能力包（与 silentInto）要的输入**原样透传**。
    //   用 `!== undefined` 判据（不是真值判据）：sender 之类可能是对象/函数，别被布尔化吃掉。
    ...(opts?.sender !== undefined ? { sender: opts.sender } : {}),
    ...(opts?.replyTarget !== undefined ? { replyTarget: opts.replyTarget } : {}),
    ...(opts?.appSecret ? { appSecret: String(opts.appSecret) } : {}),
    ...(opts?.settingsNs ? { settingsNs: String(opts.settingsNs) } : {}),   // ★ 本实例 ns（扩展读写群守则要用）
    ...(opts?.apiCall !== undefined ? { apiCall: opts.apiCall } : {}),
    ...(opts?.kernel !== undefined ? { kernel: opts.kernel } : {}),
    ...(opts?.channel !== undefined ? { channel: opts.channel } : {}),
    ...(opts?.resolveAgent ? { resolveAgent: opts.resolveAgent } : {}),
    // ★ 2026-11-30：切权限档（同上面 `!== undefined` 判据，函数不能被布尔化吃掉）
    ...(opts?.switchPermissionPreset !== undefined ? { switchPermissionPreset: opts.switchPermissionPreset } : {}),
  };
}

/** 记一次"该扩展参与了这条消息"，返回熔断原因（有的话由调用方告警） */
function noteHook(s: ExtCtxSession, ext: InboundExtension, destructiveBefore: number, logger: Logger): void {
  const key = ext.path || ext.file;
  const destructive = destructiveCountOf(s, key) > destructiveBefore;   // ★ 按路径比较，别用总数
  // ★ 2026-11-14：参与/熔断的 key 一律用**绝对路径**（与 resetBreaker 对齐）
  if (s.noted.has(key)) {
    // 早+晚两个挂点：同一条消息只记一次参与；但晚挂点又做了破坏性动作 → 把那条记录升级成 true
    if (destructive) {
      try { upgradeLastParticipation(key); } catch { /* ignore */ }
    }
    return;
  }
  s.noted.add(key);
  const reason = noteParticipation(key, destructive);
  if (reason) {
    logger.warn?.(
      `[ext-inbound] ⚠ 熔断「${ext.name}」(${ext.file}): ${reason} —— ` +
      '该扩展的消灭/静默动作已停用（消息照常放行）；改文件后 /tools-reload 或重启插件可复位',
    );
  }
}

/** 主人 openid 白名单判定（只读 ctx.message.senderId） */
function isOwnerSender(ctx: MiddlewareContext, env: ExtRunEnv): boolean {
  try {
    const id = String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? '');
    return id !== '' && env.owners.includes(id);
  } catch {
    return false;
  }
}

/**
 * 扩展**既没调 next()、也没有一次成功的消灭**时，引擎要不要替它放行？
 *
 * 这条兜底是"白名单最高优先 / 熔断后只放行"能不能真正成立的**关键一半**：
 * 扩展最常见的写法是 `if (该消灭) { ctx.annihilate(); return; }` —— 只调动作、不调 next。
 * 一旦 `annihilate` 被拒（发送者是主人 / 已熔断 / 挂点不允许），那个 `return` 仍然会把链停住，
 * 结果就是"插件说拒绝了，消息还是被吞了"。所以：
 *   · 请求过消灭但**被拒** ⇒ 引擎替它放行（记一条 warn）；
 *   · 发送者是**主人**且这次没有成功的消灭 ⇒ 同样替它放行（白名单最高优先）。
 * 两种情况之外（普通群友、扩展自己有意 `return`）⇒ 保持老契约：链停在这里。
 */
function rescueReason(ctx: MiddlewareContext, env: ExtRunEnv, s: ExtCtxSession | undefined): string | undefined {
  if (s?.annihilateRefused) return s.annihilateRefused.reason;
  if (isOwnerSender(ctx, env)) return '发送者是主人（白名单最高优先：主人的消息永远不被入站扩展吞掉）';
  return undefined;
}

/**
 * 跑一遍**早**挂点（`onInbound`）：挂载点在 quoteRef 之后、**记群历史之前**。
 *
 * 与晚挂点共用同一套兜底（单扩展 try/catch、next() 幂等且一定被 await、下游异常原样上抛），
 * 外加一条：`ctx.annihilate()` 置位后，**即便扩展又调了 next() 也不再往下走**
 * （消灭的语义是"不进历史、不进上下文、不占冷却"，只能靠"链停在这里"实现）。
 * 没导出 `onInbound` 的扩展自动跳过（不占一层 next）。
 */
export async function runEarlyInboundExtensions(
  exts: InboundExtension[],
  ctx: MiddlewareContext,
  finalNext: () => Promise<void>,
  logger: Logger,
  opts?: ExtRunOptions,
): Promise<void> {
  const env = runEnvOf(opts, logger);
  const step = async (i: number): Promise<void> => {
    const ext = exts[i];
    if (!ext) {
      await finalNext();
      return;
    }
    const hook = ext.onInbound;
    if (!hook) {
      await step(i + 1);
      return;
    }
    /** 该扩展是否已经往下走过（next() 幂等：误调两次只算第一次） */
    let onward: Promise<void> | undefined;
    const innerNext = (): Promise<void> => {
      if (onward) {
        logger.debug?.(`[ext-inbound] ${ext.file} 调了多次 next()（只算第一次）`);
        return onward;
      }
      // ★ 消灭：已请求消灭 ⇒ 这里直接"吃掉" next，链到此为止（连群历史都不会记）
      if (sessionOf(ctx)?.annihilate) {
        onward = Promise.resolve();
        return onward;
      }
      onward = step(i + 1);
      return onward;
    };
    const s = enterExtension(ctx, env, ext, 'inbound');
    // ★★ 2026-11-14（CodeRabbit）：下游扩展在 next() 里会把 s.current 改成自己，
    //   返回本扩展时必须恢复，否则它随后的 silentInto / muteUser 会记到下游头上。
    const prevCur = s.current;
    const prevPhase = s.phase;
    const before = destructiveCountOf(s, ext.path || ext.file);   // ★ 按路径取基线
    const extCtx = bindExtensionContext(ctx, s, ext);
    try {
      await hook(extCtx, innerNext);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (onward) {
        // 已经往下走过：先等下游（它自己抛的错要原样上抛），再判断这条异常属于谁
        await onward;
        logger.warn?.(`[ext-inbound] ${ext.file} 在 next() 之后抛异常(已忽略): ${msg}`);
      } else {
        logger.warn?.(`[ext-inbound] ✗ ${ext.file} 执行异常(已忽略, 本条消息继续往下走): ${msg}`);
        onward = step(i + 1);
      }
    }
    // 扩展忘了 await next() 也由引擎兜住；短路（压根没调 next / 已消灭）时这里为空操作
    if (!onward) {
      // ★ 兜底放行（见 rescueReason 注释）：消灭被拒 / 发送者是主人 ⇒ 主人的消息与"被拒的消灭"
      //   都不允许真的把链停住，否则白名单与熔断只是"纸面承诺"。
      const rescue = rescueReason(ctx, env, sessionOf(ctx));
      if (rescue) {
        logger.warn?.(
          `[ext-inbound] ${ext.file} 没有放行这条消息（${rescue}）→ 引擎替它放行：` +
          '白名单最高优先 / 熔断后只放行，都不会因为"忘了调 next()"而失效',
        );
        onward = step(i + 1);
      }
    }
    if (onward) await onward;
    // ★★ 2026-11-14（CodeRabbit）：恢复上游归属 —— 下游在 next() 里覆盖了 s.current，
    //   不回填的话本扩展接下去的动作会被算到下游那条路径的账上（熔断 key 已按路径分桶）。
    s.current = prevCur;
    s.phase = prevPhase;
    noteHook(s, ext, before, logger);
  };
  await step(0);
}

/**
 * 跑一遍**晚**挂点（`onDecide` / 默认导出）：挂载点在 mentionGate 之后、contentSanitizer 之前。
 *
 * 这是本扩展点自 2026-10-12 起的原有契约（洋葱模型：ext0 → ext1 → … → finalNext），
 * 挂载点与单元测试都直接调它（不依赖 SDK 的 `runMiddlewareChain`）。
 *
 * 三条兜底（见文件头"铁律"）：
 *   · 扩展抛错且**还没往下走** ⇒ 告警 + 替它 `next()`（用户脚本坏了，消息也绝不能被吞掉）；
 *   · 扩展抛错但**已经往下走** ⇒ 原样把下游的异常上抛（那是下游的错，不能记成"扩展坏了"）；
 *   · 扩展忘了 await `next()` ⇒ 引擎替它 await（保证中间件链的顺序语义）。
 * 扩展**不调** `next()` ⇒ 整条链到此为止（这是合法用法：这条消息被拦掉；但群历史**已经**记过）。
 */
export async function runInboundExtensions(
  exts: InboundExtension[],
  ctx: MiddlewareContext,
  finalNext: () => Promise<void>,
  logger: Logger,
  opts?: ExtRunOptions,
): Promise<void> {
  const env = runEnvOf(opts, logger);
  const step = async (i: number): Promise<void> => {
    const ext = exts[i];
    if (!ext) {
      await finalNext();
      return;
    }
    /** 该扩展是否已经往下走过（next() 幂等：误调两次只算第一次） */
    let onward: Promise<void> | undefined;
    const innerNext = (): Promise<void> => {
      if (!onward) onward = step(i + 1);
      else logger.debug?.(`[ext-inbound] ${ext.file} 调了多次 next()（只算第一次）`);
      return onward;
    };
    const s = enterExtension(ctx, env, ext, 'decide');
    // ★★ 2026-11-14（CodeRabbit）：同上，进下游前保存、出来后恢复归属
    const prevCur = s.current;
    const prevPhase = s.phase;
    const before = destructiveCountOf(s, ext.path || ext.file);   // ★ 按路径取基线
    const extCtx = bindExtensionContext(ctx, s, ext);
    try {
      await ext.middleware(extCtx, innerNext);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (onward) {
        // 已经往下走过：先等下游（它自己抛的错要原样上抛），再判断这条异常属于谁
        await onward;
        logger.warn?.(`[ext-inbound] ${ext.file} 在 next() 之后抛异常(已忽略): ${msg}`);
      } else {
        logger.warn?.(`[ext-inbound] ✗ ${ext.file} 执行异常(已忽略, 本条消息继续往下走): ${msg}`);
        onward = step(i + 1);
      }
    }
    // 扩展忘了 await next() 也由引擎兜住；短路（压根没调 next）时这里为空操作
    if (!onward) {
      // ★ 与早挂点同款兜底：晚挂点调 annihilate 会被拒（历史已记），若扩展就此 return，
      //   那条"拒绝"就变成空话 ⇒ 这里替它放行（主人消息同理）。
      const rescue = rescueReason(ctx, env, sessionOf(ctx));
      if (rescue) {
        logger.warn?.(
          `[ext-inbound] ${ext.file} 没有放行这条消息（${rescue}）→ 引擎替它放行：` +
          '白名单最高优先 / "消灭只在早挂点有效"，都不会因为"忘了调 next()"而失效',
        );
        onward = step(i + 1);
      }
    }
    if (onward) await onward;
    // ★★ 2026-11-14（CodeRabbit）：恢复上游归属 —— 下游在 next() 里覆盖了 s.current，
    //   不回填的话本扩展接下去的动作会被算到下游那条路径的账上（熔断 key 已按路径分桶）。
    s.current = prevCur;
    s.phase = prevPhase;
    noteHook(s, ext, before, logger);
  };
  await step(0);
}

/**
 * 把已装载的扩展组合成一个中间件（等价于 {@link runInboundExtensions} 的中间件写法）。
 * 挂载点用的是"可变列表 + runInboundExtensions"（为了热重载），这个组合版给需要固定列表的场景用。
 */
export function composeInboundExtensions(exts: InboundExtension[], logger: Logger, opts?: ExtRunOptions): Middleware {
  return async (ctx, next) => { await runInboundExtensions(exts, ctx, next, logger, opts); };
}

/** {@link runWakeExtensions} 的结果（诊断用；扩展本身不看它） */
export interface WakeRunResult {
  /** 真正跑到并成功的 onWake 数量 */
  ran: number;
  /** 失败的（异常/超时），只用于告警与诊断 */
  failed: Array<{ file: string; error: string }>;
  /** 预算耗尽、有扩展被跳过 */
  timedOut: boolean;
}

/**
 * 给一个扩展包一份**过期后失效**的 wake。
 *
 * 只 gate 有外部副作用的 `switchPermissionPreset` —— `Promise.race` 只是**不再等**，
 * 那个 promise 还在后台跑。扩展若在超时之后才 `switchPermissionPreset()`，
 * 权限会在**回合已经开始之后**才落地：切的是下一回合的合同，而用户以为这一回合就生效了。
 * （2026-11-30 审查指出；除非显式注入时钟，否则单测很难覆盖到，所以这里靠代码讲清楚。）
 *
 * 顺手 `Object.freeze`：同一个 wake 会传给多个扩展，防某个扩展改了字段影响后面的。
 */
function guardedWakeOf(wake: WakeContext, state: { expired: boolean }): WakeContext {
  const guarded: WakeContext = {
    ...wake,
    // ★ `segment` 必须给每个钩子**一份独立深拷贝**（2026-11-30 CodeRabbit #104 Minor）：
    //   `captureSegment()` 只 `Object.freeze(snap.items)`（冻结**数组**，不冻结元素），
    //   而同一批钩子共享同一个 snap ⇒ 第一个钩子改 `items[0].s` 会让后面的读到改后的值，
    //   等于"一个扩展能改写别人的判据"。深拷贝后各看各的。
    segment: {
      ...wake.segment,
      items: Array.isArray(wake.segment?.items) ? wake.segment.items.map((it) => ({ ...it })) : [],
    },
    switchPermissionPreset: async (preset: string) => {
      if (state.expired) return { ok: false, msg: 'onWake 已超时，本次切换已作废（不许迟到生效）' };
      try { return await wake.switchPermissionPreset(preset); }
      catch (e) { return { ok: false, msg: '切换异常: ' + (e instanceof Error ? e.message : String(e)) }; }
    },
  };
  try { Object.freeze(guarded); } catch { /* 老运行时没有 freeze 也不影响 */ }
  return guarded;
}

/**
 * 跑一遍**唤醒前**挂点（`onWake`，第三阶段）。
 *
 * 调用点只有一个：`transport/inbound.ts` 在 `captureSegment()` 之后、`agent.followup()` 之前
 * （含 nothink 兜底那条 followup；**回合中 inject 那条不跑**，那不是新回合）。
 *
 * 纪律（每条都有代价，别改）：
 *   · **串行**（不是一个接一个跑就失去"最后说话者覆盖前一个"的语义 —— 切权限档正靠这个）；
 *   · **整批共享一个预算** {@link DEFAULT_WAKE_TIMEOUT_MS}，超了就跳过剩下的，**绝不拖慢回合**；
 *   · 单个扩展抛错/超时**只告警**，不影响唤醒本身，也不影响后面的扩展；
 *   · 超时之后那个扩展**仍在后台跑**，所以给它的 wake 包了"过期即拒"（见 {@link guardedWakeOf}）。
 */
export async function runWakeExtensions(
  exts: InboundExtension[],
  wake: WakeContext,
  logger: Logger,
  opts?: { timeoutMs?: number },
): Promise<WakeRunResult> {
  const out: WakeRunResult = { ran: 0, failed: [], timedOut: false };
  const hooks = exts.filter((e) => typeof e.onWake === 'function');
  if (hooks.length === 0) return out;
  const budget = Math.max(0, Number(opts?.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS));
  const start = Date.now();
  for (const ext of hooks) {
    const left = budget - (Date.now() - start);
    if (left <= 0) {
      out.timedOut = true;
      // ★ 跳过数要减掉**已失败**的（ran 只数成功的；不减的话日志会把失败的那几个也算成"被跳过"）
      const skipped = hooks.length - out.ran - out.failed.length;
      logger.warn?.(`[ext-inbound] onWake 预算 ${budget}ms 用尽，跳过剩余 ${skipped} 个扩展（回合照常开始）`);
      break;
    }
    const per = { expired: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // ★ 计时器必须**先装**再调钩子（2026-11-30 CodeRabbit #104 Minor）：
      //   原来把 `ext.onWake(...)` 直接写在 Promise.race 的第一个元素里 —— 数组元素**按顺序求值**，
      //   所以钩子先同步跑完才轮到装计时器。钩子若同步忙 1000ms 再返回未完成 promise，
      //   实际等待会变成 1000 + 1500 = 2500ms，而不是约定的 1500ms。
      const timeoutP = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          per.expired = true;          // ★ 先置位再 reject：让它的迟到动作立即作废
          reject(new Error(`onWake 超过 ${left}ms`));
        }, left);
        // 不让一个告警计时器把进程吊着（Node 才有 unref，浏览器/测试环境没有）
        (timer as unknown as { unref?: () => void }).unref?.();
      });
      // 钩子放进微任务：保证计时器已装好之后再调用
      const hookP = Promise.resolve().then(() => ext.onWake!(guardedWakeOf(wake, per)));
      await Promise.race([hookP, timeoutP]);
      out.ran += 1;
    } catch (err) {
      per.expired = true;               // 超时/异常：拦住它之后可能还有的异步尾巴
      const msg = err instanceof Error ? err.message : String(err);
      out.failed.push({ file: ext.file, error: msg });
      logger.warn?.(`[ext-inbound] ${ext.file} 的 onWake 失败(已忽略, 回合照常开始): ${msg}`);
    } finally {
      if (timer) clearTimeout(timer);
      // ★ **成功也要失效**（2026-11-30 CodeRabbit #104 Minor）：
      //   钩子返回后再注册的延迟回调（`setTimeout(() => switchPermissionPreset(...))`）
      //   会在 agent.followup() 之后才切权限 —— 那切的是下一回合的合同。
      //   钩子执行期间**正常 await** 的切换不受影响（那时 expired 还是 false）。
      per.expired = true;
    }
  }
  return out;
}

/**
 * 唤醒前运行器登记表：**实例对象 → 运行器**（`WeakMap`，2026-11-30 第三版）。
 *
 * ## 演进（每一版都因为"身份键不唯一"被打回来）
 *
 * | 版本 | 键 | 问题 |
 * |---|---|---|
 * | v1 | `appId`（字符串） | **同一个 appId 起两个实例时互相覆盖**：A 的消息会跑 B 的扩展列表；卸载一个会把另一个的运行器一起摘掉 |
 * | v2 | `appId` + 引用计数 | 只解决"摘错"，没解决"覆盖"（CodeRabbit #104 指出） |
 * | **v3（当前）** | **`config` 对象本身**（`WeakMap`） | 每个实例一份 `config` ⇒ 天然唯一；且不持有强引用（实例销毁即可回收） |
 *
 * ## 三条纪律
 *
 * ① **登记点与查询点必须是同一个对象引用**。两边都传 `config`（`bootstrap` 为每个实例只建一份）；
 *    绝不能一边传 `config`、一边传 `{ appId }` 之类的字面量 —— 那会永远 miss。
 * ② `WeakMap` **不可枚举** ⇒ 不能用来做诊断列表；统计请用独立的计数器（见 `wakeRunnerCount()`）。
 * ③ 卸载时用 `registerDispose` 那个 `config` 引用调 `clearInboundWakeRunner(config)`，
 *    只摘自己那一份。
 */
const wakeRunnerByOwner = new WeakMap<object, (wake: WakeContext) => Promise<WakeRunResult>>();

/** 当前登记了几个运行器（`WeakMap` 不可枚举，只能靠计数；仅诊断用） */
let wakeRunnerCount = 0;

/** 登记/摘除本实例的唤醒前运行器（`fn` 省略 = 摘除） */
export function configureInboundWakeRunner(
  owner: object,
  fn?: (wake: WakeContext) => Promise<WakeRunResult>,
): void {
  if (!owner || typeof owner !== 'object') return;   // 拿不到实例身份就 fail-closed（不登记）
  if (typeof fn === 'function') {
    if (!wakeRunnerByOwner.has(owner)) wakeRunnerCount += 1;
    wakeRunnerByOwner.set(owner, fn);
  } else if (wakeRunnerByOwner.delete(owner)) {
    wakeRunnerCount = Math.max(0, wakeRunnerCount - 1);
  }
}

/**
 * 按实例摘掉运行器（卸载 / 网关重建时用）。
 *
 * 保留成独立函数而不是"`configureInboundWakeRunner(owner)`"：
 * 调用点写成带名的调用更不容易传错参数（这个坑本轮已经踩过一次）。
 */
export function clearInboundWakeRunner(owner: object): void {
  configureInboundWakeRunner(owner);
}

/** 诊断：当前登记了几个（`WeakMap` 查不了长度，只能给计数） */
export function wakeRunnerCountOf(): number {
  return wakeRunnerCount;
}

/**
 * 检查给定的入站扩展列表（绑定当前网关实际运行的 `inboundExts`）中是否存在**已装载且当前启用**的 `no_wake` 消费者。
 */
export function hasActiveNoWakeInList(list: readonly InboundExtension[] | undefined): boolean {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some((ext) => {
    if (ext.supportsNoWake !== true) return false;
    if (typeof ext.isNoWakeActive === 'function') {
      try { return ext.isNoWakeActive() === true; } catch { return false; }
    }
    return true;
  });
}

/**
 * 确认本数据根当前**实际已装载且处于启用态**的入站扩展里，是否存在支持 `no_wake`（静默不唤醒）开关的处理器。
 * 供 Bot `ready` 自动铺设私聊默认菜单前校验：若用户停用了 `switch-watch.mjs`、复制失败、或换了新版文件却未重载，
 * 均返回 `false` 跳过铺设（不覆盖用户停用配置，也不写本地完成标记）。
 */
export function hasActiveNoWakeConsumer(dataRoot: string): boolean {
  return hasActiveNoWakeInList(loadedByRoot.get(ik(dataRoot)));
}

/** 按**实例对象**跑一遍登记的 onWake 扩展；没登记（=没装扩展点/已卸载）直接返回空结果 */
export async function runWakeHooks(owner: object, wake: WakeContext): Promise<WakeRunResult> {
  const fn = owner && typeof owner === 'object' ? wakeRunnerByOwner.get(owner) : undefined;
  if (!fn) return { ran: 0, failed: [], timedOut: false };
  try {
    return await fn(wake);
  } catch (err) {
    return { ran: 0, failed: [{ file: '(wake-runner)', error: err instanceof Error ? err.message : String(err) }], timedOut: false };
  }
}

/**
 * 只把 ctx 的动作 API 提前挂上（不跑任何扩展）。
 * 正常使用不必调 —— 两个运行器都会自动挂；需要它的场景是调用方自己写了
 * "早挂点之后、晚挂点之前"的中间件，想读 `ctx.state.qqInboundForceWake` 之类由动作设置的标记。
 */
export function attachExtContext(ctx: MiddlewareContext, logger: Logger, opts?: ExtRunOptions): void {
  ensureExtSession(ctx, runEnvOf(opts, logger));
}

/**
 * 调用所有入站扩展的 `dispose()`（插件卸载 / 宿主退出 / 保存连接设置后重建网关）。
 *
 * 纪律：**逆序**执行（后装载的先清理）、单个失败只告警、整体永不抛出、幂等、清空登记。
 * 返回本次真正调用成功的 dispose 数量（没有导出的 dispose 就不算）。
 * 同时把 ext-reload 里的热重载入口摘掉 —— 否则它会一直指向这个已经死掉的实例。
 */
export async function disposeInboundExtensions(logger: Logger, dataRoot?: string): Promise<number> {
  const km = knownOf(dataRoot);
  const list = [...km.values()].reverse();
  km.clear();
  loadedByRoot.set(ik(dataRoot), []);
  registerExtInboundReloader(dataRoot, undefined);   // ★ 必须带自己的 key，否则会把别人的入口一起摘掉
  let n = 0;
  for (const ext of list) {
    if (typeof ext.dispose !== 'function') continue;
    n += 1;
    try {
      await ext.dispose();
    } catch (err) {
      logger.warn?.(`[ext-inbound] ${ext.file} dispose() 失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (n > 0) logger.info?.(`[ext-inbound] 已清理 ${n} 个入站扩展`);
  return n;
}

/** 重置模块级状态（仅供单元测试；生产不要调 —— 会把正在生效的扩展登记丢掉） */
export function __resetInboundExtensionsForTest(): void {
  loadedByRoot.clear();
  knownByRoot.clear();
}

/** 当前登记在册的扩展数（诊断用） */
export function inboundExtensionsCount(): number {
  let total = 0;
  for (const m of knownByRoot.values()) total += m.size;
  return total;
}

/** 当前生效的那一批（诊断用；返回副本，防外部改动） */
export function currentInboundExtensions(): InboundExtension[] {
  const all: InboundExtension[] = [];
  for (const arr of loadedByRoot.values()) all.push(...arr);
  return all;
}
