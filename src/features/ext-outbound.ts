/**
 * ext-outbound.ts — 【出站扩展】第六套扩展点（2026-10-16 主人定）
 *
 * ┌─ 与 ext-inbound 的对称关系 ─────────────────────────────────────────────┐
 * │ 入站：消息**进来**时改它 / 杀它          → `.qqbot-extensions/inbound/`  │
 * │ 出站：消息**出去**时改它 / 杀它 / 补发媒体 → `.qqbot-extensions/outbound/` │ ← 本文件
 * └────────────────────────────────────────────────────────────────────────┘
 *
 * 目录：`{dataRoot}/.qqbot-extensions/outbound/*.mjs`（只扫直接子文件，按文件名升序）
 *
 * 形状（与 inbound 一致，两种写法都支持）：
 * ```js
 * export const name = 'my-outbound';
 * export default async function onOutbound(ctx, next) { ...; return next(); }
 * // 或 export async function onOutbound(ctx, next) { ... }
 * ```
 *
 * **出站独有的能力**（ctx 上，详见 OutboundExtCtx）：
 *   · `ctx.text`        本条出站正文（可读）
 *   · `ctx.segments`    解析后的段（图/文/引用），来自 rich-media 的 parseOutbound
 *   · `ctx.kind`        'text' | 'markdown' | 'media' | 'card' | 'forward' | 'other'
 *   · `ctx.target`      回复目标 { scope, peerId, msgId? }
 *   · `ctx.turnId` / `ctx.chunkIndex` / **`ctx.isLastChunk`**（本回合最后一个正文块）
 *   · `ctx.rewrite(newText)`   改掉这条出站
 *   · `ctx.annihilate(reason)` 消灭这条出站（**之后不要调 next()**）
 *   · `ctx.sendMedia({...})` / `ctx.send(text)`  额外发消息（**先被动后主动**）
 *
 * 与前五套**同款**的能力（统一能力包，见 features/ext-capabilities.ts）：
 *   `emit/markdown/image/media`、`store.load/save`、`identity.*`、`api()`、`kernel`、
 *   `appendSilent/appendWake`、`logger`。由挂载点喂进来，缺哪个就优雅降级、**绝不抛**。
 *
 * ★ 供**其他扩展**调用：`globalThis[Symbol.for('im-qqbot.outbound')]`
 *   · `send(text, opts)`       发文本（先被动后主动）
 *   · `sendMedia({ path|url, text? })` 发媒体
 *   · `last()`                 最近一次出站的 ctx（含 target，便于"往刚才那个会话发"）
 *   · `active()`               当前是否正在跑出站链
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Script } from 'node:vm';
const cjsRequire = createRequire(import.meta.url);
import { scanExtFiles } from './ext-packs.js';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseOutbound, resolveSource, stripDirectives } from '../transport/rich-media.js';
import type { Logger } from '../types.js';
import {
  resolveChannelInfo,
  type ChannelInfo,
  type ChannelInfoOrProvider,
} from './channel-capabilities.js';

/** 扩展文件允许的扩展名（与 extension-store 的 ALLOWED_EXT 同款） */
const ALLOWED_EXT = new Set(['.js', '.mjs', '.cjs']);

/** 出站扩展子目录名（与 inbound / hooks / tools / botplay 并列的第六套） */
/**
 * ★ CodeRabbit #87（第 5 轮）：**当前正在执行的出站扩展名**。
 *
 * 为什么不用 `state.extension`：它是共享可变状态，只在中间件同步执行期有效；
 * `ctx.background()` 不阻塞链，后台任务真正跑的时候它早被恢复/被下一个扩展占了 ⇒
 * `ctx.store` 会写错文件。AsyncLocalStorage 跟着异步调用链走（`Promise.resolve().then`
 * 会自动继承），并发也安全 —— 与 `reasoning-bus.ts` 的 ownerStore 同一个套路。
 */
const extAls = new AsyncLocalStorage<OutboundExtension>();
/** 标记当前异步调用链是否已通过 ctx.background() 脱钩到后台（超时中止前台链时绝不误杀已脱钩的后台配图） */
const inBackgroundAls = new AsyncLocalStorage<boolean>();
/** 当前异步上下文里的扩展对象（不在任何扩展里时是 undefined） */
function currentExt(): OutboundExtension | undefined {
  return extAls.getStore();
}
/** 当前异步上下文里的扩展名（不在任何扩展里时是空串） */
function currentExtName(): string {
  return extAls.getStore()?.name ?? '';
}

export const EXT_OUTBOUND_SUBDIR = 'outbound';

/** 其他扩展取"出站操控器"的全局键（Symbol.for ⇒ 跨模块实例单例，同 ext-inbound 的 HANDLER_KEY 手法） */
export const OUTBOUND_API_KEY = Symbol.for('im-qqbot.outbound');

/** 一条待发送内容 */
export interface OutboundMessage {
  text: string;
  kind: OutboundCtx['kind'];
  source: OutboundCtx['source'];
}

/** QQ 单聊自动建议项（官方 API v2：单条最多 3 项，每项最多 20 汉字、不能为空） */
export interface SuggestPromptItem {
  text: string;
}

/**
 * ★ 2026-12-19：出站消息附加装饰（一等公民，替代扩展自行 apiCall + annihilate 的绕路方案）。
 *
 * 多个扩展可在同一条出站链里协作挂载不同字段（例如 A 挂 keyboard，B 挂 suggestPrompt），
 * 由宿主在最终正文块统一合并发送并负责分块、被动→主动降级、纯文本兜底与 `onSent` 回执。
 */
export interface OutboundDecorations {
  /** QQ 内联按钮键盘对象（对应官方 `keyboard` 字段，群聊/私聊均支持） */
  keyboard?: unknown;
  /** QQ 自动建议气泡（对应官方 `suggest_prompt` 字段，仅私聊 c2c 生效，最多 3 条） */
  suggestPrompt?: SuggestPromptItem[];
}

/** 当前会话生效模型只读快照（省去扩展翻私有 globalThis.__qqbotManagers） */
export interface OutboundSessionModel {
  provider: string;
  model: string;
  effort?: string;
}

/** 同步内容变换；返回一条、多条或 null/[] */
export type OutboundTransform = (message: Readonly<OutboundMessage>) => OutboundMessage | OutboundMessage[] | null;

/** 一次出站的载体（正文 + 元信息），扩展可读写 `text` */
export interface OutboundCtx {
  /** 本条出站正文（扩展可读；改它请用 rewrite()） */
  text: string;
  /** 解析后的段（rich-media.parseOutbound 的结果；拿不到时是空数组） */
  segments: unknown[];
  /** 这条出站是什么 */
  kind: 'text' | 'markdown' | 'media' | 'card' | 'forward' | 'other';
  /** 产生本条消息的宿主事件 */
  source: 'assistant/message' | 'tool/call' | 'tool/result' | 'turn/end' | 'unknown';
  /** 回复目标（被动回复优先靠它自带的 msgId；targetId 与 peerId 自动互通） */
  target: { scope?: string; peerId?: string; targetId?: string; msgId?: string; eventId?: string } | null;
  /** ★ 2026-11-29：当前出站模式。**`passive` 下"回合末汇总"类扩展应主动退让**（见 RunOutboundOptions 注释） */
  outboundMode: string;
  /** 本回合 id（同一回合的所有正文块共享；没有回合概念时是空串） */
  turnId: string;
  /** 本回合内的第几个正文块（从 0 起） */
  chunkIndex: number;
  /**
   * **是否本回合最后一个正文块**。
   *
   * ⚠️ 2026-11-30 契约修正：**不要用它做「只在最后一块动手」的开关** —— 该值恒为 `false`。
   *
   * 背景：`transport/outbound.ts` 的 `outboundHookFor()` **不传**这个字段
   * （那里也写着「普通块在发送那一刻无法知道后面还有没有，硬给只会误导」），
   * 而 `makeOutboundCtx()` 从 1.13.29 起把它改成了 `opts.isLastChunk === true`
   * ⇒ 不传就是 `false`。于是任何 `if (ctx.isLastChunk === false) return next()` 的扩展
   * **永远在第一条就退出**（实测：一个真实扩展因此整条链路失效）。
   *
   * 想做「回合最后一次」请判 `ctx.phase === 'turnEnd'`（那条路径显式传 `isLastChunk: true`）。
   * 本字段保留只为兼容 turnEnd 路径的旧写法。
   */
  isLastChunk: boolean;
  /**
   * ★ 2026-11-29：**本条出站是否已被消灭**（只读）。
   *
   * 在 `await next()` **之后**读它，就能知道"下游扩展有没有把这条杀掉"。
   * 典型场景：一个扩展先 `rewrite()` 了新内容、又把原内容从自己的缓存里删了，
   * 结果被下游 `annihilate`。**知道它之后该怎么办，由扩展自己决定** —— 注意"放回去"是个坑：
   * 暂存若在 kill 后放回，而它只增不减、时间戳又被新块刷新，就会**跨回合累积**（实测会越滚越长）。
   * 实务上建议直接丢弃：下游说别发，那就别发。
   */
  readonly killed: boolean;
  /** 被消灭的原因（未消灭时是空串） */
  readonly reason: string;
  /** ★ 当前渠道信息与运行时能力（按平台分支请读 `channel.platform`，按能力分支请用 `channel.has(...)` / `channel.capabilities`） */
  readonly channel: ChannelInfo;
  /** ★ 2026-12-19：出站链超时中止信号（到达宿主硬超时预算时自动 abort，扩展可直接传给 fetch） */
  readonly signal?: AbortSignal;
  /** ★ 2026-12-19：本次出站链截止时间戳（ms，与 signal 配套） */
  readonly deadlineMs?: number;
  /** ★ 2026-12-19：当前回合是否处于静默态（如 webTurnSilent；静默态下 ctx.send/sendMedia 等外发动作会被拦） */
  readonly silenced?: boolean;
  /** ★ 2026-12-19：当前会话实际生效的模型只读快照（拿不到时为 undefined） */
  readonly sessionModel?: Readonly<OutboundSessionModel>;
  /** ★ 2026-12-19：本条出站已挂载的装饰（keyboard / suggestPrompt，只读快照） */
  readonly decorations?: Readonly<OutboundDecorations>;
  /** 当前发送器（发媒体/文本用） */
  sender: unknown;
  /** 数据根 */
  dataRoot: string;
  /** 主人 openid 白名单 */
  owners: string[];
  /** 带 token 的官方 API 调用 */
  apiCall?: unknown;
  /** 插件自己的 cordis Context（能力包里的 kernel） */
  kernel?: unknown;
  /** 插件 logger */
  logger: Logger;

  // ── 动作（出站独有）────────────────────────────────────────────
  /** 改写本条出站正文；返回 false = 已经消灭了（改也没意义） */
  rewrite(newText: string): boolean;
  /** 登记同步内容变换（仅 send 阶段） */
  transform(fn: OutboundTransform): boolean;
  /** 消灭本条出站（**之后不要调 next()**，否则引擎会记 warn）；返回 false = 已熔断/被拒 */
  annihilate(reason: string): boolean;
  /**
   * ★ 2026-12-19：为最终发送的正文挂载 QQ 内联按钮键盘（`keyboard`），不阻断下游扩展。
   * 传 `null`/`undefined` 可清除已挂载的键盘；仅 `send` 阶段且未消灭/未超时时生效。
   */
  setKeyboard?(keyboard: unknown | null): boolean;
  /**
   * ★ 2026-12-19：为最终发送的私聊正文挂载 QQ 自动建议气泡（`suggest_prompt`，≤3 条、每条 ≤20 字符）。
   * 接受字符串数组或 `{ text }[]`；传 `null`/空数组可清除；群聊会在发送层自动忽略不报错。
   */
  setSuggestPrompt?(items: ReadonlyArray<string | SuggestPromptItem> | null): boolean;
  /**
   * ★ 2026-12-19：读取本扩展在设置面板保存的配置（`{dataRoot}/.qqbot-extensions/.state/ext-config/<文件id>.json`）。
   * 文件不存在或损坏时安全回落 `defaults`；绝不抛出。
   */
  getConfig?<T extends Record<string, unknown> = Record<string, unknown>>(defaults?: T): T;
  /**
   * ★★ 2026-10-16 主人定的架构：**丢后台** ★★
   *
   * 出站链与"正文发送"唯一的联系就是**读一眼内容**；任何"选图/算分/发媒体"这类重活
   * **一律丢到后台独立跑**，绝不 await、绝不阻塞正文 —— 正文该多快就多快，
   * 图片是**事后补发**的（走 `ctx.sendMedia` 的"先被动后主动"独立通道）。
   *
   * 用法（扩展里）：
   * ```js
   * ctx.background(async () => {
   *   const kw = await 选图耗时逻辑(ctx.text);
   *   await ctx.sendMedia({ path });
   * });
   * return next();     // ← 立刻放行正文，不等上面跑完
   * ```
   */
  /**
   * ★★ 2026-10-16：**这一趟是哪个阶段**（主人实测指出：一段回复有多段正文，
   *   每段都各走一次 `sendRichOutbound` ⇒ "第一段"根本不是回合最后一块）★★
   *   · `'send'`    = 正文**发送前**（挂载点在 `sendRichOutbound` 入口）—— 只做**改写/消灭**
   *                   这类必须同步生效的事；**配图不要放这里**。
   *   · `'turnEnd'` = **回合真正结束**（挂载点在 `outbound.ts` 的 `turn/end`：flush 之后、
   *                   与 passive 收尾同一时机）—— 这里 `text` 就是 `turnBlocks.last`，
   *                   **是这一回合权威的最后一块正文**，且正文早发完了，配图随便慢。
   */
  phase: 'send' | 'turnEnd';
  /**
   * ★★ 2026-12-01（CodeRabbit #118 Major）：**这是"回合末改写结果的代发"，不是新的正文块**。
   *
   * ## 收集型扩展必须据此退让
   *
   * `turnEnd` 里某扩展 `rewrite()` 出完整正文后，内核会把它**重新走一遍出站链**发出去
   * （这样 `[MEDIA:]`、分块、引用短号才正常）。这一趟 `reattach === true`。
   *
   * 为什么必须有这个标记：光靠"跳过刚改写过的那个扩展"挡不住**多个收集型扩展**。
   * 实机反例（CodeRabbit 构造并验证）：
   *   · `collect-a` 在 send 阶段缓存 + `annihilate()` ⇒ **链终止，`collect-b` 根本没跑**；
   *   · turnEnd 时只有 `collect-a` 有缓存、只有它 `rewrite()` ⇒ `rewrittenBy = ['collect-a']`；
   *   · 重发那趟跳过了 `collect-a`，但 `collect-b` **是第一次见到正文** ⇒ 它又缓存 + 消灭
   *     ⇒ 用户收不到本回合正文，缓存还会带进下一回合。
   *
   * ## 怎么用（契约，`docs/extension-contract.md` 有同款说明）
   *
   * 如果你的扩展属于"**把正文收走、等回合末再补发**"那一类（缓存 + `annihilate`），
   * 在 `send` 分支开头加一行：
   *
   * ```js
   * if (ctx.reattach) return next();   // 这是别人回合末的产物，别再收一遍
   * ```
   *
   * 只做"改写/发媒体"的扩展（TTS 摘标记、情绪按钮发卡）**不用管它**，照常处理即可。
   */
  reattach?: boolean;
  background(task: () => unknown): void;
  /** 额外发一条媒体（**先被动后主动**）；返回是否成功 */
  sendMedia(input: { path?: string; url?: string; text?: string }): Promise<boolean>;
  /** 额外发一条文本（**先被动后主动**）；返回是否成功 */
  /**
   * 发一条文本（先被动后主动）。要纯文本语义（不走 markdown）请用 `emit`，或传 `preferText: true`
   *
   * ★ issue #135：默认 **不跑出站链**（防递归 —— 链里的扩展自己再调 send 会无限套娃）。
   *   拆条补发想让下游扩展继续处理时，传 `runChain: true`：
   *   · 会自动跳过调用方自己（`skipExtensions` 可再追加）；
   *   · 用 AsyncLocalStorage 记重入深度，超过 {@link RUN_CHAIN_DEPTH_LIMIT} 层直接放弃；
   *   · 跑完链后按 `parseOutbound` 拆段，媒体段走 `sender.sendMedia`、文本段走原通道
   *     （`sendViaOutboundChannel` 本身只发文本，不认 `[MEDIA:]`）。
   */
  send(
    text: string,
    opts?: {
      adaptive?: boolean;
      preferText?: boolean;
      /** 是否让正文再过一遍出站链（默认 false，保持旧行为） */
      runChain?: boolean;
      /** 额外跳过的扩展名（`runChain` 时生效；调用方自己总会被跳过） */
      skipExtensions?: readonly string[];
    },
  ): Promise<boolean>;
  /** 审计/诊断一行（走 logger.debug + 落盘审计，最坏也只是丢日志，绝不抛） */
  note(msg: string): void;

  // ── 与前五套同款的统一能力（缺就降级，绝不抛）─────────────────
  /** 发一条**纯文本**（优先 sendText，宿主没有就降级 markdown）。⚠️ 出站版**不支持** `emit(text, at)` 的 @ 参数 */
  emit?: (text: string) => unknown;
  markdown?: (text: string) => unknown;
  /** 发图：`image(url)` 或 `image({url}|{localPath})`（与 media 同口径判 url/本地路径） */
  image?: (src: string | { url?: string; localPath?: string }) => unknown;
  media?: (kind: string, source: string, text?: string) => unknown;
  /**
   * 出站扩展的 KV。**兼容两种写法**（子代理审查 M1：此前只实现 keyed 形态，
   * 照文档写 `save(obj)` 会把 key 存成 "[object Object]" 并静默返回 true）：
   * - `load()` → 整对象；`load('k')` → 单键
   * - `save(obj)` → 整表覆盖；`save('k', v)` → 单键
   *
   * 按扩展名分文件（`outbound-<name>.json`）；坏文件不会被当成空表覆盖（读失败 → 写入返回 false）。
   */
  store?: {
    load: (k?: string) => unknown;
    save: (k: string | Record<string, unknown>, v?: unknown) => boolean;
  };
  identity?: { user?: unknown; owners?: string[]; peer?: unknown };
  api?: (path: string) => Promise<unknown>;
  appendSilent?: (text: string) => unknown;
  /**
   * 唤醒模型处理一条新消息（走正常回合，dsh 会先补人设）。
   *
   * ★ 2026-11-24（社区补丁 Bemly/dsh-plug 指出）：这个能力类型里早就有，但 `makeOutboundCtx`
   *   从来没挂上 ⇒ 扩展里 `typeof ctx.appendWake === 'function'` 恒为 false，
   *   `annihilate()` 掉正文后**无法告知模型**，消息静默蒸发、turn/end 还报 completed。
   *   现在由挂载点喂进来；拿不到就是 undefined，调用方自己判空。
   */
  appendWake?: (text: string) => Promise<boolean>;
  /**
   * ★ 2026-12-18：当前回合即时插话反馈（优先 `agent.steer` → 忙时 `agent.inject` → 空闲退回 `appendWake`）。
   * 适合出站拦截/风格校验后立刻在当前回合下一步告知模型重写，不必等整回合结束后再开下一轮。
   * 可选传 `{ asOwner: true, ownerOpenid? }` 按主人白名单赋予本回合主人身份（默认 `false`）。
   */
  appendInterject?: (text: string, opts?: { asOwner?: boolean; ownerOpenid?: string }) => Promise<boolean>;
}

/** 出站中间件签名：与 inbound 的 `(ctx, next)` 对称 */
export type OutboundMiddleware = (ctx: OutboundCtx, next: () => Promise<void>) => unknown;

/** 一个已装载的出站扩展 */
/** 一次出站的结果（给扩展的 `onSent`） */
export interface OutboundSentResult {
  /** 是否至少有一个块发成功 */
  ok: boolean;
  /** 最终发出去的正文（可能被扩展改写过） */
  text: string;
  /** 目标 */
  target?: unknown;
  /** 失败原因（ok=false 时有） */
  error?: string;
  /** 发失败的块数 */
  failedBlocks: number;
  /**
   * ★ 2026-12-01（子代理 B2）：本次被 `skipExtensions` 跳过的扩展名。
   *
   * 放进 result 而不是只靠 `notifyOutboundSent` 的第三个形参：
   * 它现在有两处调用点，但将来任何新路径（第三方、内部重构）直接调它都会
   * **静默退回"不过滤"**（`Array.isArray(skip) ? skip : []` 是 fail-open）。
   * 放在结果对象里 ——「谁发起的就由谁带上」，调用点漏传也不会错。
   */
  skipped?: readonly string[];
  /** 被杀（扩展 annihilate）时为 true，此时 ok=false */
  killed: boolean;
}

export interface OutboundExtension {
  /** 文件名（含扩展名） */
  file: string;
  /** 绝对路径 */
  path: string;
  /** 展示名：模块导出的 `name` 优先，否则去扩展名的文件名 */
  name: string;
  /** ★ 2026-12-19：可选执行顺序（数字越小越先执行，默认 0；同值保持原有文件名稳定顺序） */
  order?: number;
  /** 中间件 */
  middleware: OutboundMiddleware;
  /** 可选：`dispose()` */
  dispose?: () => unknown;
  /**
   * 可选：**发送结果回执**（2026-11-11 新增）。
   * 出站链跑完、消息真的发出去之后调用，告诉扩展"这条到底发成了没有"。
   * 以前扩展只能看到"链内抛错"，看不到 transport 的最终结果（外部作者实测上报过）。
   */
  onSent?: (result: OutboundSentResult) => unknown;
}

/** 一次装载的汇总 */
export interface OutboundLoadResult {
  total: number;
  skipped: number;
  /** 按 order 升序（默认 0，同值保持文件名稳定顺序；直接交给 runOutboundChain） */
  middleware: OutboundMiddleware[];
  extensions: OutboundExtension[];
  files: string[];
  /**
   * 本次**命中 ESM 缓存**、模块没重新执行的文件（URL 与上次相同）。
   *
   * ★ CodeRabbit #80（第 3 轮）：思考回调清理后要不要恢复，全看这个 ——
   *   命中缓存 ⇒ 模块里那句 `onDelta(...)` 没再执行 ⇒ 得把旧回调放回去；
   *   没命中（文件改了）⇒ 以新模块的注册结果为准，**不恢复**（用户可能就是想删掉注册）。
   */
  cachedPaths: string[];
  /** 本次扫到的全部扩展文件（绝对路径；用来判断"哪些文件这次根本没装载"，例如被停用） */
  scannedPaths: string[];
}

export interface LoadOutboundOptions {
  dataRoot: string;
  logger: Logger;
  /** ★ 2026-12-19：由 reloadExtOutbound 传入清理前快照中的思考回调归属集合（`${dataRoot}#${abs}`） */
  activeReasoningOwners?: ReadonlySet<string>;
}

/** 跑链的入参（除正文外都可缺，缺了对应能力降级） */
export interface RunOutboundOptions {
  /** ★ 2026-12-01：本次是"回合末改写结果的代发"（见 OutboundCtx.reattach） */
  reattach?: boolean;
  /**
   * ★ 2026-12-01：按**扩展名**跳过（不是整条链关掉）。
   *
   * 起因：`transport/outbound.ts` 在「turnEnd 提交」时传 `enabled: false` 防死循环
   * （turn-once 那种扩展不能再看见自己刚重发的正文），但那会把**整条链**关掉 ——
   * 于是 `phase='send'` 那批扩展（TTS 摘标记、情绪按钮发卡）全部不跑，
   * 表现就是「开了 turn-once 之后 `[语音合成]` 原样发出去」。
   *
   * 现在改成只跳过**制造这次重发的那一个扩展**，其余照跑。
   */
  skipExtensions?: readonly string[];
  dataRoot?: string;
  /**
   * ★ issue #135：agent 工作目录。
   *   `runChain: true` 时要把链产出的正文按 Segment 拆开，媒体段的**相对路径**要靠它解析
   *   （绝对路径/URL 不需要）。缺省 undefined ⇒ 相对路径原样交给底层，由底层决定成败。
   */
  cwd?: string;
  owners?: string[];
  sender?: unknown;
  target?: unknown;
  turnId?: string;
  chunkIndex?: number;
  isLastChunk?: boolean;
  kind?: OutboundCtx['kind'];
  source?: OutboundCtx['source'];
  segments?: unknown[];
  apiCall?: unknown;
  kernel?: unknown;
  /** 当前渠道信息或其动态探测提供器（官方 IM 实时探测适配器能力，QQ 自研返回静态快照） */
  channel?: ChannelInfoOrProvider;
  logger?: Logger;
  /** ★ 2026-12-19：出站链超时中止信号与截止时间戳 */
  signal?: AbortSignal;
  deadlineMs?: number;
  /** ★ 2026-12-19：本回合是否处于静默态（webTurnSilent 等；true 时 ctx.send/sendMedia 等被拒发） */
  silenced?: boolean;
  /** ★ 2026-12-19：当前会话实际生效模型快照 */
  sessionModel?: OutboundSessionModel;
  /** ★ 2026-10-16：'send'（正文发送前，默认）或 'turnEnd'（回合结束，可做配图） */
  phase?: 'send' | 'turnEnd';
  /**
   * ★ 2026-11-29：当前出站模式（adaptive / detail / passive / silent / nothink）。
   *
   * 为什么扩展需要它：**passive 收尾**（正文块 > 5 时补发最后一块）是 `sendMarkdown` 直发、
   * **绕过出站扩展链**的。所以"攒到回合末一次发"这类扩展在 passive 下会把内容发两遍 ——
   * 而那是静默发生的，用户只会看到重复。给扩展一个判据，让它自己主动退让。
   */
  outboundMode?: string;
  /**
   * ★ 2026-11-24（社区补丁指出）：挂载点喂进来的"唤醒模型"能力 ——
   *   扩展 `annihilate()` 掉正文后，靠它告诉模型"这条被拦了，重写一版"。
   *   缺了就降级成 undefined，扩展自己判空。
   */
  appendWake?: (text: string) => unknown;
  /** ★ 2026-12-18：当前回合即时插话反馈（steer → 忙时 inject → followup；支持可选 `{ asOwner, ownerOpenid }`） */
  appendInterject?: (text: string, opts?: { asOwner?: boolean; ownerOpenid?: string }) => unknown;
  /**
   * ★ 2026-11-24：静默注入（只落上下文、不唤醒）—— 与能力包的 `appendSilent` 同义。
   *   由挂载点喂进来，缺了就 undefined。
   */
  appendSilent?: (text: string) => unknown;
}

export function outboundExtensionsDir(dataRoot: string): string {
  return join(String(dataRoot || ''), '.qqbot-extensions', EXT_OUTBOUND_SUBDIR);
}

/**
 * ★ 2026-10-16：**配置一次**（dataRoot + logger），之后 `loadOutboundExtensions()` 可以不传参。
 *
 * 为什么这么设计：出站链的挂载点在 `transport/outbound-buffer.ts`（很热、每轮都跑），
 * 而"装到哪些扩展"是启动/热刷时才关心的事。让本模块自己记住配置，
 * `features/ext-reload.ts` 的 `reloadExtOutbound()` 就能**直接调装载器**，
 * 不必像 inbound 那样再往 `gateway/middleware-setup.ts` 里塞一个注册表回调（少改一个大文件）。
 */
/**
 * ★★ 2026-11-14（P1）：`cfg` / `loaded` / `breaker` 从**模块级单例**改成**按实例分桶**。
 *
 *   原来：每个实例启动都调一次 configureOutboundExtensions()，整体覆盖同一个 `cfg`/`loaded`
 *   ⇒ 同进程两个机器人时，后启动那台把前者整个顶掉：A 发消息时跑的是 B 装载的扩展列表，
 *    扩展拿到的 ctx.dataRoot 也是 B 的（状态/台账/表情包库全落错目录），A 的语音直接静默失效。
 *
 *   现在：key = 归一化 dataRoot；`owner`（每实例唯一的 QQBotSender/bot 对象）登记进 WeakMap，
 *   runOutboundChain 用 `opts.sender` 反查该实例的桶。**查不到且多桶 ⇒ 直通（fail-closed，不猜）**。
 */
interface ObBucket {
  /**
   * cfg.apiCall = 官方 API 调用 `(method, path, body)`；群管理功能没开时是 undefined
   * cfg.kernel   = 本实例的 cordis Context（入站/命令/工具三套早就在传，出站一直漏接线
   *                ⇒ issue #135：扩展读 `ctx.kernel` 恒为 undefined，拿不到宿主服务）
   */
  cfg: { dataRoot: string; logger: Logger; apiCall?: unknown; kernel?: unknown; cwd?: string; channel?: ChannelInfoOrProvider };
  loaded: OutboundExtension[];
  breaker: Map<string, number>;
  /** 文件名 → 上次装载用的 URL（含 `?v=` 与可选 `&g=`），用来判断本次是否命中 ESM 缓存 */
  urls: Map<string, string>;
  /** ★ 2026-12-19：被 dispose/卸载过的绝对路径 → 导入代次（重新启用未改文件时强制重新初始化，绝不复用已退役模块） */
  disposedGen: Map<string, number>;
  /** ★ 2026-12-19：按桶串行化热重载（防并发 /tools-reload 重复调用 dispose 或后写覆盖） */
  loadQueue: Promise<void>;
  /** ★ 2026-12-19：曾注册过 reasoning-bus 思考回调的绝对路径（停用时 clearReasoningHandlers 会清掉，重启用必须重跑顶层重新注册） */
  reasoningPaths: Set<string>;
}
const buckets = new Map<string, ObBucket>();
const ownerKey = new WeakMap<object, string>();
/** 按发送实例（owner）独立保存渠道能力提供器，避免同 dataRoot 多实例互相覆盖渠道配置 */
const ownerChannel = new WeakMap<object, ChannelInfoOrProvider>();
let fallbackKey = '';

/** 统一扩展配置文件 ID 规范化（与 settings-host.js extConfigPath 100% 同口径：保留中文，其余非安全字符转下划线） */
export function sanitizeExtConfigId(rawId: string): string {
  return String(rawId || '').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

/**
 * 判定是否为“投递结果不确定”的网络/超时异常（沿 cause 链最多查 5 层，兼容 Node fetch undici 与普通对象错误）。
 * 这类错误下平台可能已收到请求，禁止外层剥锚点再重发以免重复送达。
 */
export function isUncertainNetworkError(err: unknown): boolean {
  let cur: unknown = err;
  for (let hop = 0; hop < 5 && cur !== null && cur !== undefined; hop++) {
    const parts: string[] = [];
    if (cur instanceof Error) {
      const flagged = cur as { uncertainDelivery?: unknown; code?: unknown; cause?: unknown };
      if (flagged.uncertainDelivery === true || flagged.code === 'UNCERTAIN_DELIVERY') return true;
      parts.push(cur.name, cur.message);
      if (typeof flagged.code === 'string' || typeof flagged.code === 'number') parts.push(String(flagged.code));
      cur = flagged.cause;
    } else if (typeof cur === 'object') {
      const o = cur as { uncertainDelivery?: unknown; name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
      if (o.uncertainDelivery === true || o.code === 'UNCERTAIN_DELIVERY') return true;
      if (typeof o.name === 'string') parts.push(o.name);
      if (typeof o.message === 'string') parts.push(o.message);
      if (typeof o.code === 'string' || typeof o.code === 'number') parts.push(String(o.code));
      cur = o.cause;
    } else {
      parts.push(String(cur));
      cur = undefined;
    }
    const text = parts.join(' ');
    if (/AbortError|ETIMEDOUT|ECONNRESET|ECONNABORTED|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|fetch failed|socket hang up|other side closed|\btimeout\b/i.test(text)) {
      return true;
    }
  }
  return false;
}

/** 归一化 key：反斜杠/大小写只在 Windows 折叠（POSIX 上它们是合法文件名字符） */
function obKey(dataRoot: string | undefined): string {
  const raw = String(dataRoot || '');
  if (process.platform !== 'win32') return raw.replace(/\/+$/, '');
  return raw.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

function ensureBucket(
  dataRoot: string,
  logger: Logger,
  apiCall?: unknown,
  kernel?: unknown,
  cwd?: string,
  channel?: ChannelInfoOrProvider,
): ObBucket {
  const k = obKey(dataRoot);
  let b = buckets.get(k);
  // ★ issue #135：kernel / cwd / channel 与 apiCall 同口径 —— 只在「有值」时写进 cfg。
  //   ⚠️ 更新已有桶时必须**先展开旧 cfg**：否则同一个 dataRoot 后来再调一次
  //      不传 kernel/cwd/channel 的 configureOutboundExtensions，先前接好的线会被整锅端掉。
  const patch = {
    ...(apiCall !== undefined ? { apiCall } : {}),
    ...(kernel !== undefined ? { kernel } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(channel !== undefined ? { channel } : {}),
  };
  if (!b) {
    b = {
      cfg: { dataRoot: String(dataRoot ?? ''), logger, ...patch },
      loaded: [],
      breaker: new Map<string, number>(),
      urls: new Map<string, string>(),
      disposedGen: new Map<string, number>(),
      loadQueue: Promise.resolve(),
      reasoningPaths: new Set<string>(),
    };
    buckets.set(k, b);
  } else {
    b.cfg = { ...b.cfg, dataRoot: String(dataRoot ?? ''), logger, ...patch };
  }
  fallbackKey = k;
  return b;
}

/** 按发送方（bot 对象）反查它所属实例的桶；单实例时兜底唯一桶；多实例且无身份 → undefined */
function bucketOf(sender?: unknown): ObBucket | undefined {
  if (sender && typeof sender === 'object') {
    const k = ownerKey.get(sender as object);
    if (k) return buckets.get(k);
  }
  if (buckets.size === 1) return Array.from(buckets.values())[0];
  return undefined;
}

/** 配置出站扩展的数据根与日志器（插件启动时调一次；热刷时复用） */
export function configureOutboundExtensions(opts: {
  dataRoot: string;
  logger: Logger;
  owner?: object;
  apiCall?: unknown;
  /**
   * ★ issue #135：本实例的 cordis Context。
   *   入站（middleware-setup ~412）、命令（~786）、工具三套早就在传，**只有出站漏了**
   *   ⇒ 出站扩展 `ctx.kernel` 恒为 undefined，拿不到宿主注册的服务。
   */
  kernel?: unknown;
  /** ★ issue #135：agent 工作目录，供 `ctx.send({ runChain: true })` 解析媒体相对路径 */
  cwd?: string;
  /** 当前渠道信息或其动态探测提供器，自动注入到每条出站 `ctx.channel` */
  channel?: ChannelInfoOrProvider;
}): void {
  ensureBucket(opts.dataRoot, opts.logger, opts.apiCall, opts.kernel, opts.cwd, opts.channel);
  // owner = 该实例的 QQBotSender（bot）对象：runOutboundChain 从 opts.sender 反查它
  if (opts.owner) {
    ownerKey.set(opts.owner, obKey(opts.dataRoot));
    if (opts.channel !== undefined) ownerChannel.set(opts.owner, opts.channel);
  }
}

/** 当前已配置的出站扩展数据根（空串=没配）—— 供热刷判断"刷的是不是你要的那个实例" */
/**
 * 登记真正走发送链的对象，用于 runOutboundChain / notifyOutboundSent 反查桶。
 *
 * ★★ 2026-11-14（CodeRabbit）：**不能用 middleware-setup 里的 SDK bot 当 owner** ——
 *   实际走链的是 bootstrap 另建的 sender 字面量（createOutboundHandler 传的是它），
 *   两个对象不是同一个 ⇒ WeakMap 永远 miss ⇒ 多实例下所有出站都会跳过扩展。
 *   所以 sender 创建后要单独登记一次（SDK bot 可同时登记，无害）。
 */
export function registerOutboundOwner(
  dataRoot: string,
  owner: unknown,
  channel?: ChannelInfoOrProvider,
): void {
  if (owner && typeof owner === 'object') {
    ownerKey.set(owner as object, obKey(dataRoot));
    if (channel !== undefined) ownerChannel.set(owner as object, channel);
  }
}

export function unregisterOutboundOwner(owner: unknown): void {
  if (owner && typeof owner === 'object') {
    ownerKey.delete(owner as object);
    ownerChannel.delete(owner as object);
  }
}

export function currentOutboundDataRoot(): string {
  return String(buckets.get(fallbackKey)?.cfg.dataRoot ?? '');
}

/** 重新装载（供热刷用）：没配置过则安静返回空结果 */
export async function reloadOutboundExtensions(
  dataRoot?: string,
  extraOpts?: { activeReasoningOwners?: ReadonlySet<string> },
): Promise<OutboundLoadResult> {
  // ★ P1：按 dataRoot 取桶（不传就用当前 fallback 桶，兼容旧的单实例调用）
  const b = buckets.get(dataRoot ? obKey(dataRoot) : fallbackKey);
  if (!b) return emptyResult();
  return loadOutboundExtensions({ ...b.cfg, ...(extraOpts?.activeReasoningOwners ? { activeReasoningOwners: extraOpts.activeReasoningOwners } : {}) });
}

// ─────────────────────────── 装载 ───────────────────────────

// （P1：全局 loaded 已并入 buckets，各实例一份）

function emptyResult(files: string[] = []): OutboundLoadResult {
  return { total: 0, skipped: 0, middleware: [], extensions: [], files, cachedPaths: [], scannedPaths: [] };
}

function pickFn(...cands: unknown[]): OutboundMiddleware | undefined {
  for (const c of cands) if (typeof c === 'function') return c as OutboundMiddleware;
  return undefined;
}

function normalizeOutbound(mod: unknown, file: string, abs: string, logger: Logger): OutboundExtension | null {
  const m = mod as {
    name?: unknown;
    order?: unknown;
    priority?: unknown;
    default?: unknown;
    onOutbound?: unknown;
    middleware?: unknown;
    dispose?: unknown;
    onSent?: unknown;
  };
  const fn = pickFn(m?.onOutbound, m?.default, m?.middleware, typeof mod === 'function' ? mod : undefined);
  if (!fn) {
    logger.warn(`[ext-outbound] ${file} 没有可用的出站中间件（需要 onOutbound / default / middleware 之一），已跳过`);
    return null;
  }
  const rawOrder = m?.order !== undefined ? m.order : m?.priority;
  const parsedOrder = typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? rawOrder : 0;
  // ★ 2026-12-19（CodeRabbit Major）：CommonJS 裸函数导出（module.exports = function middleware(){}）
  //   不要把 JS 内置的 Function.name 当作扩展名，保持与 ESM namespace 一致的文件名回退（避免 ctx.store / skipExtensions 撞名）。
  const explicitName =
    typeof mod === 'function'
      ? undefined
      : (typeof m?.name === 'string' && m.name.trim() ? m.name.trim() : undefined);
  return {
    file,
    path: abs,
    name: explicitName ?? file.replace(/\.[^.]+$/, ''),
    ...(parsedOrder !== 0 ? { order: parsedOrder } : {}),
    middleware: fn,
    ...(typeof m?.dispose === 'function' ? { dispose: m.dispose as () => unknown } : {}),
    ...(typeof m?.onSent === 'function' ? { onSent: m.onSent as (r: OutboundSentResult) => unknown } : {}),
  };
}

const DISPOSE_TIMEOUT_MS = 1500;

/** 安全调用被卸载/重载的旧扩展 dispose()（在导入新模块之前完成，异步清理带超时保护） */
async function disposeReplacedOutbound(
  prevLoaded: readonly OutboundExtension[],
  keptPaths: ReadonlySet<string>,
  logger: Logger,
): Promise<void> {
  if (prevLoaded.length === 0) return;
  for (const old of prevLoaded) {
    if (keptPaths.has(old.path)) continue;
    if (typeof old.dispose !== 'function') continue;
    try {
      const r = old.dispose();
      if (r && typeof (r as { then?: unknown }).then === 'function') {
        await withTimeoutSingle(Promise.resolve(r), DISPOSE_TIMEOUT_MS).catch((err: unknown) => {
          logger.warn(`[ext-outbound] ${old.name} dispose() 异步失败/超时(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } catch (err) {
      logger.warn(`[ext-outbound] ${old.name} dispose() 失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function fileVersion(p: string): string {
  try {
    // ⚠️ 本包是 ESM，**不能用 require**（inbound 那边也是静态 import statSync）
    return String(statSync(p).mtimeMs);
  } catch {
    return '0';
  }
}

/**
 * 扫描 `{dataRoot}/.qqbot-extensions/outbound/*.mjs` 并装载。
 *
 * 目录不存在 / 为空 → 返回空结果、**不打日志**；
 * 单文件失败 → 只 warn 并继续；本函数**永不抛出**。
 * 重新调用 = 热重载（按桶串行化，先清理被卸载/变更的旧扩展并推进导入代次，再装载新模块）。
 */
export async function loadOutboundExtensions(opts: LoadOutboundOptions): Promise<OutboundLoadResult> {
  const bucket = buckets.get(obKey(opts.dataRoot));
  if (!bucket) return loadOutboundExtensionsImpl(opts, undefined);
  const run = bucket.loadQueue.catch(() => undefined).then(() => loadOutboundExtensionsImpl(opts, bucket));
  bucket.loadQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function loadOutboundExtensionsImpl(
  opts: LoadOutboundOptions,
  bucket: ObBucket | undefined,
): Promise<OutboundLoadResult> {
  const { dataRoot, logger } = opts;
  // ★ 2026-10-24：内置目录 + 所有扩展包（只取直接子文件）
  const hits = scanExtFiles(dataRoot, 'outbound', ALLOWED_EXT);
  const prevLoaded = bucket ? [...bucket.loaded] : [];
  const prevLoadedPaths = new Set(prevLoaded.map((e) => e.path));

  const buildUrl = (abs: string): string => {
    const gen = bucket?.disposedGen.get(abs) ?? 0;
    return pathToFileURL(abs).href + `?v=${fileVersion(abs)}` + (gen > 0 ? `&g=${gen}` : '');
  };
  const bumpGen = (abs: string): void => {
    if (!bucket) return;
    bucket.disposedGen.set(abs, (bucket.disposedGen.get(abs) ?? 0) + 1);
  };

  const clearCjsCache = (abs: string): void => {
    if (!/\.(cjs|js)$/i.test(abs)) return;
    try {
      const resolved = cjsRequire.resolve(abs);
      delete cjsRequire.cache[resolved];
    } catch {
      try { delete cjsRequire.cache[abs]; } catch { /* ignore */ }
    }
  };

  /**
   * 判定文件是否应按 CommonJS 装载（支持 `.cjs` 与 CommonJS 语义的 `.js`，同时保持 ESM `.js` 走 `import(url)`）。
   * 规则：`.cjs` 必走 CJS；`.mjs` 必走 ESM；`.js` 先查最近 `package.json` 的 `type` 字段，未声明时用 `vm.Script`
   * 做零执行语法判定（`export`/`import`/`import.meta`/顶层 `await` 会抛错 ⇒ 走 ESM，否则走 CJS）。
   */
  const isCjsFile = (abs: string): boolean => {
    if (/\.cjs$/i.test(abs)) return true;
    if (/\.mjs$/i.test(abs)) return false;
    if (!/\.js$/i.test(abs)) return false;
    let dir = dirname(abs);
    while (true) {
      const pkgPath = join(dir, 'package.json');
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { type?: unknown };
          if (pkg && pkg.type === 'module') return false;
          if (pkg && pkg.type === 'commonjs') return true;
        } catch { /* ignore invalid package.json and continue */ }
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    try {
      const src = readFileSync(abs, 'utf8').replace(/^#![^\n]*\n/, '');
      new Script(`(function(exports,require,module,__filename,__dirname){\n${src}\n})`);
      return true;
    } catch {
      return false;
    }
  };

  const ownerRoot = String(dataRoot || '');
  const hadReasoning = (abs: string): boolean => (
    bucket?.reasoningPaths.has(abs) === true
    || opts.activeReasoningOwners?.has(`${ownerRoot}#${abs}`) === true
  );

  if (hits.length === 0) {
    // 清理前先停向退役扩展分派新正文
    if (bucket) bucket.loaded = [];
    await disposeReplacedOutbound(prevLoaded, new Set(), logger);
    for (const old of prevLoaded) {
      // 声明了 dispose() 或曾注册过思考回调（已被 reload 清空）的退役扩展必须推进代次/清缓存，
      // 确保重启用时能重新初始化并重新注册回调；纯无状态/无 dispose 且无思考回调的老扩展保持与基线一致。
      if (typeof old.dispose === 'function' || hadReasoning(old.path)) {
        bumpGen(old.path);
        clearCjsCache(old.path);
      }
    }
    return emptyResult();
  }

  // ① 先判定哪些旧扩展保持未变（命中当前 ESM 缓存且仍在 loaded），在开始清理前即摘除退役扩展停止新分派，
  //    随后在导入新模块**之前**先 dispose()；对声明了 dispose()、曾注册思考回调或文件确有改动的旧扩展推进代次/清缓存。
  const hitAbsSet = new Set(hits.map((h) => h.abs));
  const keptPaths = new Set<string>();
  for (const hit of hits) {
    const url = buildUrl(hit.abs);
    if (prevLoadedPaths.has(hit.abs) && bucket?.urls.get(hit.abs) === url) {
      keptPaths.add(hit.abs);
    }
  }
  if (bucket) {
    bucket.loaded = prevLoaded.filter((e) => keptPaths.has(e.path));
  }
  await disposeReplacedOutbound(prevLoaded, keptPaths, logger);
  for (const old of prevLoaded) {
    if (!keptPaths.has(old.path)) {
      const modified = hitAbsSet.has(old.path);
      if (typeof old.dispose === 'function' || hadReasoning(old.path) || modified) {
        bumpGen(old.path);
        clearCjsCache(old.path);
      }
    }
  }

  const files = hits.map((h) => h.name);
  const result = emptyResult(files);
  // ★ 2026-11-21（issue #78 / CodeRabbit #80）：装载期间标出"这批回调属于哪个实例"，
  //   这样 `/tools_reload` 只清掉本实例的思考回调（别的实例不重载，清了就再也回不来）。
  //
  //   ★ 第 2 轮复审：归属不能存全局变量 —— 装载是 `await import()`，两个实例并发装载会互相覆盖。
  //   改成 AsyncLocalStorage：归属跟着这次 `run()` 的异步调用链走。
  const rb = await import('./reasoning-bus.js').catch(() => undefined);
  for (const hit of hits) {
    const f = hit.name;
    const abs = hit.abs;
    try {
      const url = buildUrl(abs);
      // ★ CodeRabbit #80（第 3/4 轮）：URL 与上次相同且未被卸载 ⇒ ESM 缓存命中，模块**不会重新执行**。
      //   用**绝对路径**做 key：`scanExtFiles` 不按文件名去重，不同目录同名扩展会串。
      result.scannedPaths.push(abs);
      const isCjs = isCjsFile(abs);
      const prevUrl = bucket?.urls.get(abs);
      const cached = keptPaths.has(abs) && prevUrl === url;
      if (cached) result.cachedPaths.push(abs);
      else if (prevUrl !== url) clearCjsCache(abs);
      // ★ 归属细化到"实例#文件"：这样恢复时可以只挑"命中缓存 / 这次没装载"的那些模块。
      // ★ 2026-12-19（CodeRabbit Major）：CJS（.cjs 与 CommonJS .js）经由 cjsRequire 加载，配合 clearCjsCache
      //   才能真正重跑模块初始化（Node ESM import() 对 CJS 无视 ?v=&g= 查询参数，会复用已 dispose 的旧实例）。
      const doImport = (): Promise<unknown> => (isCjs ? Promise.resolve(cjsRequire(abs)) : import(url));
      const mod = (rb && typeof rb.runWithReasoningOwner === 'function'
        ? await rb.runWithReasoningOwner(`${ownerRoot}#${abs}`, doImport)
        : await doImport()) as Parameters<typeof normalizeOutbound>[0];
      bucket?.urls.set(abs, url);
      // 记录本文件在新鲜导入后是否注册了思考回调（缓存命中时保持既有标记，避免因清后待恢复误删）
      if (bucket && !cached && rb && typeof rb.countReasoningHandlers === 'function') {
        if (rb.countReasoningHandlers(`${ownerRoot}#${abs}`) > 0) bucket.reasoningPaths.add(abs);
        else bucket.reasoningPaths.delete(abs);
      }
      const ext = normalizeOutbound(mod, f, abs, logger);
      if (!ext) {
        bumpGen(abs);
        clearCjsCache(abs);
        result.skipped += 1;
        continue;
      }
      result.total += 1;
      result.extensions.push(ext);
      result.middleware.push(ext.middleware);
    } catch (err) {
      // 重载失败（如语法错）：推进代次并清 CJS 缓存，防止用户撤回修改恢复旧 mtime 后复用到已 dispose 的旧模块
      bumpGen(abs);
      clearCjsCache(abs);
      result.skipped += 1;
      logger.warn(`[ext-outbound] ✗ ${f} 装载失败(已跳过, 不影响其它出站扩展): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // ★ 2026-12-19：按可选 `order`（默认 0）稳定排序 —— 未声明 order 的老扩展保持原有文件名顺序，零破坏。
  result.extensions.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  result.middleware = result.extensions.map((e) => e.middleware);
  result.files = result.extensions.map((e) => e.file);
  // ★★ 2026-11-14 修（审查发现）：`resetOutboundBreaker()` 原来**全仓无调用点** ——
  //   扩展一旦被熔断（连续把消息改坏/抛错），只有重启插件才能恢复，/tools-reload 也没用。
  //   装载 = 复位，与入站扩展的"改文件后重载即恢复"保持一致。
  for (const e of result.extensions) { try { resetOutboundBreaker(e.name); } catch { /* ignore */ } }
  if (bucket) bucket.loaded = result.extensions;
  if (result.total > 0) {
    logger.info(
      `[ext-outbound] 已装载 ${result.total} 个出站扩展: ${result.extensions.map((e) => e.name).join(', ')}` +
        (result.skipped > 0 ? `（跳过 ${result.skipped} 个）` : ''),
    );
  }
  return result;
}

/** 当前已装载的出站扩展（诊断用） */
/**
 * 把一次出站的结果回执给所有出站扩展的 `onSent(result)`（2026-11-11）。
 *
 * 调用方是 `transport/outbound-buffer.ts`：**消息真的发完之后**才调。
 * 每个扩展独立 try/catch + 单次超时保护，**绝不因为扩展报错影响发送结果**。
 */
/** 单个出站扩展 onSent 的超时（超时只放弃它，不影响其它扩展与发送结果） */
const NOTIFY_TIMEOUT_MS = 3000;

/** 给单个 Promise 套超时；超时 reject，调用方自己吞 */
function withTimeoutSingle<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('onSent timeout')), ms);
    if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export async function notifyOutboundSent(
  result: OutboundSentResult,
  owner?: unknown,
  /**
   * ★ 2026-12-01（子代理 B3）：本次被 `skipExtensions` 跳过的扩展名 —— 它们**不该收 onSent 回执**。
   *
   * 语义上 skipExtensions 等价于"当作没装"，但回执原来仍会发给它们：
   * turn-once 那种扩展收到"这条发出去了"会以为自己的合并生效了，而实际上它这趟根本没跑。
   * 当前内置 turn-once 没实现 onSent 所以无实害，但契约不该自相矛盾。
   */
  skip?: readonly string[],
): Promise<void> {
  const exts = bucketOf(owner)?.loaded ?? [];
  if (exts.length === 0) return;
  // ★★ 2026-11-14 修（审查发现）：注释一直写着「单次超时保护」，实现却只有 try/catch，
  //   而且是**串行 await** —— 一个扩展卡住（比如在 onSent 里做了网络请求）会拖住后面所有扩展，
  //   还会拖住调用方（发送完成后的收尾）。改成**并行 + 单个超时**：互不拖累。
  // ★ 2026-12-01（子代理 B2）：两个来源**合并去重**，而不是"第三参优先" ——
  //   优先级写法下，将来某个调用点传了空数组 []、却只把名单写进 result.skipped，
  //   就会**静默不过滤**（空数组是最容易手滑传的值）。合并后两条路都算数。
  const skipSet = new Set([
    ...(Array.isArray(skip) ? skip : []),
    ...(Array.isArray(result.skipped) ? result.skipped : []),
  ].map((x) => String(x)));
  await Promise.allSettled(
    exts
      .filter((e) => !skipSet.has(String(e.name ?? '')) && typeof e.onSent === 'function')
      .map(async (ext) => {
        try {
          // ★ 2026-11-24（子代理复核 Major）：这里**必须**包 ALS —— 发送完成后链早已退出，
          //   不包的话 `ctx.store` 会落进 shared 文件（实测两个扩展互相覆盖）。
          await withTimeoutSingle(
            extAls.run(ext, () => Promise.resolve(ext.onSent!(result))),
            NOTIFY_TIMEOUT_MS,
          );
        } catch { /* 扩展自己炸了/超时，不影响别人，也不影响发送结果 */ }
      }),
  );
}

export function listOutboundExtensions(): OutboundExtension[] {
  const out: OutboundExtension[] = [];
  for (const b of buckets.values()) out.push(...b.loaded);
  return out;
}

/**
 * ★★ 4.1（第二版修正）：**当前是否有启用的出站扩展**。
 *
 * 为什么流式必须问这一句：`StreamingWriter` 直接把增量 `update()` 到平台，
 * **不经过** `sendRichOutbound()` —— 而 `rewrite()` / `annihilate()` / `transform()`
 * 全都挂在那条路上（`docs/extension-contract.md` 明确约定"每条消息发送前运行出站扩展"）。
 * 装了出站扩展的实例，流式会让扩展**完全失效**（包括查重扩展 annihilate 掉正文）。
 *
 * 取舍：有出站扩展 → 私聊**回落完整正文静态路径**（100% 保留扩展语义）；
 *   没装 → 正常流式。这比"流式里跑一遍扩展"安全得多（流式是增量，扩展要完整正文）。
 */
export function hasActiveOutboundExtensions(dataRoot?: string): boolean {
  // ★★ 2026-12-10（主人实测 + 哈基米独立复核）：**必须按实例过滤** ——
  //   同进程跑两个机器人（im-qqbot-2 / im-qqbot-3）时，`buckets` 里有两个桶。
  //   原来无条件遍历**全部**桶 ⇒ 只在 A 实例启用的出站扩展，会把 B 实例的流式
  //   一起挡死（`streamableNow()` 直接返回 false），表现为"B 明明关了所有扩展却没流式"。
  //
  //   这正是手册 §26.0 铁律「模块级可变状态一律按实例分桶」—— 
  //   出站链 `cfg`/`loaded` 就在当年那六次踩坑清单里，查询侧漏了同一件事。
  if (dataRoot) {
    const b = buckets.get(obKey(dataRoot));
    return Boolean(b && Array.isArray(b.loaded) && b.loaded.length > 0);
  }
  // 没传 dataRoot（老调用点）⇒ 保持原行为，宁可保守
  for (const b of buckets.values()) {
    if (Array.isArray(b.loaded) && b.loaded.length > 0) return true;
  }
  return false;
}

// ─────────────────────────── 执行 ───────────────────────────

/** 熔断：某扩展连续把消息改坏/抛错到阈值就停用它（与 inbound 的熔断同思路） */
const breaker = new Map<string, number>();
const BREAKER_LIMIT = 5;

/** 改文件 + tools_reload = 复位通道 */
export function resetOutboundBreaker(name?: string): void {
  if (name) breaker.delete(name);
  else breaker.clear();
}

function noteBreaker(name: string, logger: Logger): number {
  const n = (breaker.get(name) ?? 0) + 1;
  breaker.set(name, n);
  if (n === BREAKER_LIMIT) {
    logger.warn(`[ext-outbound] ${name} 连续出错 ${n} 次，已停用（改文件后 tools_reload 可复位）`);
  }
  return n;
}

let active = 0;
let lastCtx: OutboundCtx | null = null;

/**
 * 扩展调 `send(text)` **没给 target** 时，是否回落到"最近一次出站的会话"。
 *
 * ★ 2026-11-21（issue #78）：默认 **false（fail-closed）**。
 *   旧行为是回落 ⇒ 多会话并发/思考流这类"没有明确目标"的发送会串台
 *   （实测：私聊任务的思考草稿发进了无关的群）。业界主流（Slack/Telegram/Discord）
 *   也都是"没有 channel 就拒发"。真要旧行为，把配置 `outboundLastCtxFallback` 打开。
 *
 * ★ CodeRabbit #80：开关按**发送器实例**存（WeakMap），不是模块级单变量 ——
 *   否则后启动的实例（默认 false）会把先启动实例的 true 覆盖掉。
 */
const fallbackByOwner = new WeakMap<object, boolean>();
/** 拒发告警节流：第一次必打，之后每 200 次打一次 */
let rejectedNoTarget = 0;

/**
 * `isLastChunk` 契约告警（2026-11-30）：整个进程只打一次。
 *
 * 为什么加：`transport/outbound.ts:outboundHookFor()` 不传该字段，
 *   而 `makeOutboundCtx()` 在 1.13.29 之后把它算成 `false`
 *   ⇒ 扩展里 `if (ctx.isLastChunk === false) return` 会**每条都在第一步退出**，
 *   表现为「扩展明明装载成功却从不生效」，且**没有任何日志**。
 *   这里补一次 warn，让「契约失真」在日志里可见，而不是靠人肉排查。
 *
 * 不改语义（仍返回 false）：给普通块硬判 true 同样是错的（无法预知后面还有没有）。
 */
let isLastChunkWarned = false;
function warnIsLastChunkMissingOnce(logger: { warn?: (m: string) => void }): void {
  if (isLastChunkWarned) return;
  isLastChunkWarned = true;
  try {
    logger.warn?.(
      '[ext-outbound] isLastChunk 为 false：普通发送路径不提供该字段（设计如此）。'
      + "扩展请改用 ctx.phase === 'turnEnd' 判断回合最后一次，"
      + '否则 if (ctx.isLastChunk === false) return 会让扩展永不生效。',
    );
  } catch {
    /* 日志失败不影响出站 */
  }
}

/** 由 bootstrap 按配置设置（每个实例各自一份，互不影响） */
export function setOutboundLastCtxFallback(owner: unknown, v: boolean): void {
  if (owner && typeof owner === 'object') fallbackByOwner.set(owner as object, v === true);
}

/**
 * 记下"当前发送器"（bootstrap 建好 sender 时调），供设置页保存时热改开关 ——
 * 否则面板改了 `outboundLastCtxFallback` 只更新 config，发送侧读的仍是启动时那份 WeakMap。
 *
 * ★ CodeRabbit：**按实例（settingsNs）绑**，不能只留一个 —— 多实例时"最后启动的那个"会顶掉前面的，
 *   保存 A 的设置反而改到 B 的开关。
 */
const senderByNs = new Map<string, object>();
export function setOutboundSender(ns: string, sender: unknown): void {
  if (!sender || typeof sender !== 'object') return;
  senderByNs.set(String(ns || 'im-qqbot'), sender as object);
}
export function outboundSenderOf(ns: string): object | null {
  return senderByNs.get(String(ns || 'im-qqbot')) ?? null;
}

/** 诊断用：该发送器是否允许回落 */
export function outboundLastCtxFallbackEnabled(owner?: unknown): boolean {
  if (!owner || typeof owner !== 'object') return false;
  return fallbackByOwner.get(owner as object) === true;
}

/** 当前是否正在跑出站链（其他扩展可用于"别在我发消息时又触发我"） */
export function outboundActive(): boolean {
  return active > 0;
}

/** 最近一次出站的 ctx（其他扩展可用它拿 target 往同一个会话补发） */
export function lastOutboundCtx(): OutboundCtx | null {
  return lastCtx;
}

interface OutboundChainState {
  text: string;
  killed: boolean;
  reason: string;
  /** ★ 2026-11-29：扩展**主动改写**过正文（用于 turnEnd 判断"要不要提交"）。
   *  不能用"文本变没变"判断 —— 单块回合里内容本来就没变，但扩展确实要求发回来。 */
  rewritten?: boolean;
  /**
   * ★ 2026-12-01（CodeRabbit + 子代理独立指出同一个 Major）：**真正改写正文的那个扩展名**。
   *
   * 为什么要它：transport/outbound.ts 在 turnEnd 提交后要重发这趟结果，重发时必须
   * 「跳过刚刚改写的那一个扩展」—— 否则它会在 send 阶段把这趟正文**再收走一次**
   * （任何"回合末汇总"类扩展都会中招），整回合一个字都不出，且全程零日志。
   *
   * 以前那里写死 turn-once 字面量，只覆盖了内置示例；用户自己写的 collect 一样会中招，
   * 扩展一改名还会静默失效。现在由链自己记：谁改的就跳谁。
   */
  rewrittenBy?: string[];
  transforms?: Array<{ fn: OutboundTransform; extension?: OutboundExtension }>;
  /** ★ 2026-12-19：出站装饰（keyboard / suggestPrompt），由宿主在最终文本块统一合并发送 */
  decorations?: OutboundDecorations;
  extension?: OutboundExtension;
}

/** 规范化自动建议列表（QQ API v2：≤3 条、每条按 Unicode 码点 ≤20 字、非空、去重） */
function normalizeSuggestPromptItems(items: ReadonlyArray<string | SuggestPromptItem>): SuggestPromptItem[] {
  const out: SuggestPromptItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const raw = typeof it === 'string' ? it : (it && typeof it === 'object' ? String((it as { text?: unknown }).text ?? '') : '');
    const cleaned = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    const clipped = Array.from(cleaned).slice(0, 20).join('').trim();
    if (!clipped || seen.has(clipped)) continue;
    seen.add(clipped);
    out.push({ text: clipped });
    if (out.length >= 3) break;
  }
  return out;
}

function hasDecorations(d?: OutboundDecorations): boolean {
  if (!d) return false;
  return d.keyboard !== undefined || (Array.isArray(d.suggestPrompt) && d.suggestPrompt.length > 0);
}

function snapshotDecorations(d?: OutboundDecorations): Readonly<OutboundDecorations> | undefined {
  if (!hasDecorations(d)) return undefined;
  return Object.freeze({
    ...(d!.keyboard !== undefined ? { keyboard: d!.keyboard } : {}),
    ...(Array.isArray(d!.suggestPrompt) && d!.suggestPrompt.length > 0
      ? { suggestPrompt: d!.suggestPrompt.map((x) => ({ text: x.text })) }
      : {}),
  });
}

const UNSAFE_CFG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 构造一条出站的 ctx（**导出**出来，方便其他扩展/工具直接造一条去发）。
 */
export function makeOutboundCtx(
  initialText: string,
  opts: RunOutboundOptions = {},
  state: OutboundChainState = { text: initialText, killed: false, reason: '' },
): OutboundCtx {
  const logger = opts.logger ?? ({ info() {}, warn() {}, debug() {}, error() {} } as unknown as Logger);
  // ★ 2026-12-19：兼容 ReplyTarget（targetId）与旧契约文档（peerId），两边自动互通
  const rawT = opts.target && typeof opts.target === 'object' ? (opts.target as Record<string, unknown>) : null;
  const t: OutboundCtx['target'] = rawT
    ? ({
        ...rawT,
        ...(rawT.peerId === undefined && typeof rawT.targetId === 'string' ? { peerId: rawT.targetId } : {}),
        ...(rawT.targetId === undefined && typeof rawT.peerId === 'string' ? { targetId: rawT.peerId } : {}),
      } as OutboundCtx['target'])
    : null;
  const sessionModelSnapshot: Readonly<OutboundSessionModel> | undefined =
    opts.sessionModel && typeof opts.sessionModel === 'object' && (opts.sessionModel.provider || opts.sessionModel.model)
      ? Object.freeze({
          provider: String(opts.sessionModel.provider ?? ''),
          model: String(opts.sessionModel.model ?? ''),
          ...(opts.sessionModel.effort ? { effort: String(opts.sessionModel.effort) } : {}),
        })
      : undefined;
  const isSilenced = opts.silenced === true;
  const isAborted = (): boolean => opts.signal?.aborted === true;
  /** 前台同步链已超时中止（已通过 ctx.background() 脱钩的后台配图不受下游超时牵连） */
  const isForegroundAborted = (): boolean => opts.signal?.aborted === true && inBackgroundAls.getStore() !== true;
  /**
   * 造一份绑定到具体扩展名的 store。
   *
   * ★ CodeRabbit #87（第 5 轮）：
   *   - 文件名用 `outbound-<安全名>-<8位hash>.json`：纯替换会把 `扩展甲`/`扩展乙` 都压成 `_`（互相覆盖），
   *     加 8 位哈希保证唯一，同时保留可读前缀。
   *   - `save(obj)` 整表写也要先 `readAll().ok` —— 坏文件时不能覆盖。
   */
  // ★ 子代理复核 m2：getter 每次访问都新建对象 + 重算 sha1（实测 17.6µs/次），
  //   而且 `ctx.store !== ctx.store` 这种引用不稳定会让扩展的写法很别扭。按扩展名缓存。
  const storeCache = new Map<string, NonNullable<OutboundCtx['store']>>();
  const storeForCached = (extensionName: string): NonNullable<OutboundCtx['store']> => {
    let s = storeCache.get(extensionName);
    if (!s) {
      s = storeFor(extensionName);
      storeCache.set(extensionName, s);
    }
    return s;
  };
  const storeFor = (extensionName: string): NonNullable<OutboundCtx['store']> => {
    const raw = String(extensionName || 'shared');
    const safe = raw.replace(/[^\w.-]+/g, '_').slice(0, 40) || 'x';
    const hash = createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 8);
    const dir = join(String(opts.dataRoot ?? ''), '.qqbot-extensions', 'data');
    const file = join(dir, 'outbound-' + safe + '-' + hash + '.json');

    // ★ 子代理复核 m1：多一个 `existed` —— 用来区分"文件不存在"（load() 应返回 undefined，
    //   与 caps.store 一致）和"文件存在但是空表"（返回 {}）。
    const readAll = (): { ok: boolean; existed: boolean; data: Record<string, unknown> } => {
      const out: Record<string, unknown> = Object.create(null);
      if (!opts.dataRoot) return { ok: false, existed: false, data: out };
      let raw2 = '';
      try {
        raw2 = readFileSync(file, 'utf8');
      } catch (e) {
        const code = (e as { code?: string } | undefined)?.code;
        return { ok: code === 'ENOENT', existed: false, data: out };
      }
      try {
        const v = JSON.parse(raw2);
        if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, existed: true, data: out };
        for (const k of Object.keys(v as Record<string, unknown>)) {
          Object.defineProperty(out, k, {
            value: (v as Record<string, unknown>)[k],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return { ok: true, existed: true, data: out };
      } catch {
        return { ok: false, existed: true, data: out };
      }
    };

    const writeAll = (all: Record<string, unknown>): boolean => {
      if (!opts.dataRoot) return false;
      // ★ CodeRabbit 第 6 轮：根表上可调用的 `toJSON` 会被 JSON.stringify 当钩子调用，
      //   把整表换成它返回的值（比如 []）—— 数据直接没了还返回 true。拒绝写入，保留旧文件。
      //   非函数值（普通字符串等）当键名照常允许。
      if (typeof (all as { toJSON?: unknown }).toJSON === 'function') return false;
      try {
        mkdirSync(dir, { recursive: true });
        const tmp = file + '.tmp-' + process.pid;
        writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
        renameSync(tmp, file);
        return true;
      } catch {
        return false;
      }
    };

    return {
      load: (k?: string): unknown => {
        const r = readAll();
        if (!r.ok) return undefined;
        if (k === undefined) {
          // ★ 子代理复核 m1：① 没文件 → undefined（与 caps.store 一致，别让扩展把 {} 当"有数据"）
          //                  ② 返回**普通对象** —— 原来直接返回 Object.create(null) 的，
          //                     扩展写 data.hasOwnProperty(x) / data.toString() 会直接 TypeError
          if (!r.existed) return undefined;
          const plain: Record<string, unknown> = {};
          for (const kk of Object.keys(r.data)) {
            Object.defineProperty(plain, kk, {
              value: r.data[kk],
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
          return plain;
        }
        const key = String(k);
        return Object.prototype.hasOwnProperty.call(r.data, key) ? r.data[key] : undefined;
      },
      save: (k: string | Record<string, unknown>, v?: unknown): boolean => {
        // ★ 整表写（`save(obj)`）也要拒绝覆盖坏文件
        if (k && typeof k === 'object') {
          // 顺序：先验旧文件（坏文件不覆盖）→ 再复制（getter 抛错也不冒泡）→ 最后写
          if (!readAll().ok) return false;
          const all: Record<string, unknown> = Object.create(null);
          try {
            for (const kk of Object.keys(k as Record<string, unknown>)) {
              Object.defineProperty(all, kk, {
                // ★ CodeRabbit 第 6 轮：取值可能触发 getter 抛错 —— 必须在 try 里，
                //   否则调用方拿不到 false，异常直接冒到出站链。
                value: (k as Record<string, unknown>)[kk],
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
          } catch {
            return false;
          }
          return writeAll(all);
        }
        const key = String(k ?? '');
        if (!key) return false;
        const r = readAll();
        if (!r.ok) return false;
        Object.defineProperty(r.data, key, { value: v ?? null, enumerable: true, configurable: true, writable: true });
        return writeAll(r.data);
      },
    };
  };

  const self: OutboundCtx = {
    text: state.text,
    segments: Array.isArray(opts.segments) ? opts.segments : [],
    kind: opts.kind ?? 'text',
    source: opts.source ?? 'unknown',
    target: t,
    outboundMode: String(opts.outboundMode ?? ''),
    turnId: String(opts.turnId ?? ''),
    chunkIndex: Number(opts.chunkIndex ?? 0),
    // ★ 2026-11-29（子代理审查 🟡-5）：默认值改成 false。
    //   原来是 `!== false` ⇒ 不传就算 true ⇒ **每个中间块都自称"最后一块"**，
    //   想"只在最后一块动手"的扩展会被反向误导（比不给更糟）。
    //   真正的"最后一块"由 `phase === 'turnEnd'` 表达；turnEnd 那条路径已显式传 true。
    // ⚠️ 2026-11-30：`opts.isLastChunk === true` 会让**普通发送路径**恒为 false
    //   （`transport/outbound.ts` 的 `outboundHookFor()` 不传该字段）。
    //   这里补一条**可观测性**：如果是 send 阶段却拿到 false，说明调用方没传 ——
    //   扩展若拿它当开关就会静默空转，所以留一条一次性告警，别让契约失真变成哑巴坑。
    isLastChunk: (() => {
      if (opts.isLastChunk === true) return true;
      // ⚠️ 2026-11-30（CodeRabbit #103）：**必须用 `opts.logger`，不能用本地 `logger`**。
      //   本地那个是 `merged.logger ?? noop` —— 直接调 `makeOutboundCtx()` 且没传 logger 时它是空实现，
      //   而 `warnIsLastChunkMissingOnce` 一进去就把 `isLastChunkWarned` 置 true ⇒
      //   **告警被 noop 静默吞掉，之后经 runOutboundChain 的普通发送（有真 logger）也再也不打**。
      //   只在真有 logger 时才消耗那一次机会。
      if (opts.phase !== 'turnEnd' && opts.logger) warnIsLastChunkMissingOnce(opts.logger as { warn?: (m: string) => void });
      return false;
    })(),
    // ★ 只读 getter：扩展在 `await next()` 之后读它，可知下游有没有把这条杀掉
    get killed() { return state.killed; },
    /** ★ 2026-11-29：被消灭的原因（未消灭时是空串）。与 `killed` 配套，别再读不存在的 `ctx.reason`。 */
    get reason() { return state.reason; },
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) ? { deadlineMs: opts.deadlineMs } : {}),
    ...(isSilenced ? { silenced: true } : {}),
    ...(sessionModelSnapshot ? { sessionModel: sessionModelSnapshot } : {}),
    get decorations() { return snapshotDecorations(state.decorations); },
    phase: opts.phase === 'turnEnd' ? 'turnEnd' : 'send',
    reattach: opts.reattach === true,
    sender: opts.sender ?? null,
    dataRoot: String(opts.dataRoot ?? ''),
    owners: Array.isArray(opts.owners) ? opts.owners.map(String) : [],
    apiCall: opts.apiCall,
    kernel: opts.kernel,
    get channel(): ChannelInfo { return resolveChannelInfo(opts.channel); },
    logger,
    // ★ 2026-11-24（社区补丁 Bemly/dsh-plug 指出）：由挂载点提供，缺则 undefined；异常一律 fail-soft
    ...(typeof opts.appendWake === 'function'
      ? {
          appendWake: async (text: string): Promise<boolean> => {
            try {
              const r = await (opts.appendWake as (x: string) => unknown)(String(text ?? ''));
              // ★ 子代理复核 m6：原来 `r !== false` 会把 undefined/void 当成成功。
              //   挂载点喂进来的是 Promise<boolean>，所以这里要求**明确 true**。
              return r === true;
            } catch {
              return false;
            }
          },
        }
      : {}),
    ...(typeof opts.appendInterject === 'function'
      ? {
          appendInterject: async (text: string, iOpts?: { asOwner?: boolean; ownerOpenid?: string }): Promise<boolean> => {
            try {
              const r = await (opts.appendInterject as (x: string, o?: { asOwner?: boolean; ownerOpenid?: string }) => unknown)(
                String(text ?? ''),
                iOpts,
              );
              return r === true;
            } catch {
              return false;
            }
          },
        }
      : {}),
    // ★ 2026-11-24：静默注入 / 官方 API —— 由挂载点喂进来，缺则 undefined
    ...(typeof opts.appendSilent === 'function'
      ? {
          appendSilent: async (text: string): Promise<boolean> => {
            try {
              const r = await (opts.appendSilent as (x: string) => unknown)(String(text ?? ''));
              return r === true;
            } catch {
              return false;
            }
          },
        }
      : {}),
    ...(typeof opts.apiCall === 'function'
      ? {
          // ★ CodeRabbit：apiCall 契约是 (method, path, body)；用 async+try/catch 才能同时接住
          //   同步抛错和 Promise 拒绝（只挂 .catch 接不住同步抛）
          api: async (path: string): Promise<unknown> => {
            try {
              return await (opts.apiCall as (m: string, p: string) => Promise<unknown>)('GET', String(path ?? ''));
            } catch (err) {
              return { ok: false, err: { code: 'THROWN', human: err instanceof Error ? err.message : String(err) } };
            }
          },
        }
      : {}),
    // ★ 2026-11-24（主人要求补齐"契约承诺但没实现"）：出站扩展此前只有 send/sendMedia 两个动作，
    //   其余能力类型上留了口却一个都没接。这里按"能用现有通道实现的就地实现"补齐：
    //   emit/markdown/image/media 走 send/sendMedia；store 落 dataRoot；identity 从 opts 取。
    emit(text: string): Promise<boolean> {
      if (isSilenced) {
        logger.debug?.('[ext-outbound] 当前回合处于静默态（silenced），已跳过 ctx.emit');
        return Promise.resolve(false);
      }
      if (isForegroundAborted()) {
        logger.debug?.('[ext-outbound] 出站链已超时中止（signal.aborted），已跳过迟到的 ctx.emit');
        return Promise.resolve(false);
      }
      // ★ 2026-11-24（子代理复核 Major）：**走统一入口**，只多传一个 preferText。
      //   上一版在 ctx 里自己调 sender.sendText：① 绕过了 sendViaOutboundChannel 的空串校验
      //   ⇒ `emit('')` 会真的发出一条空消息还返回 true；② 生产 sender 根本没有 sendText，
      //   那段分支是死代码（测试还因此假通过）。现在：空串由统一入口拒掉，
      //   有 sendText 用 sendText，没有就降级 sendMarkdown。
      const ownTarget = (t ?? self.target ?? undefined) as unknown;
      return sendViaOutboundChannel({ text: String(text ?? '') }, { ...opts, target: ownTarget }, { preferText: true });
    },
    markdown(text: string): Promise<boolean> {
      // ★ CodeRabbit：直接复用 self.send —— 它内部就**优先走 sendMarkdown**，
      //   且自带"先被动后主动"（被动 msgId 失效时会摘掉 msgId 重发）。
      //   自己再实现一遍只会丢掉主动兜底：msgId 一死就永远发不出去。
      return self.send(String(text ?? ''));
    },
    image(src: string | { url?: string; localPath?: string }): Promise<boolean> {
      // ★ 子代理审查 M5：原来无条件 `{ url: src }` —— 本地路径和 `{localPath}` 对象都会变成畸形参数，
      //   失败还被 catch 吞成 false（无日志）。现在按 url/本地路径两种形态分别发。
      const s =
        src && typeof src === 'object'
          ? String((src as { url?: string }).url ?? (src as { localPath?: string }).localPath ?? '')
          : String(src ?? '');
      if (!s) return Promise.resolve(false);
      const isUrl = /^https?:\/\//i.test(s) || s.startsWith('qqbot-media://');
      return self.sendMedia({ kind: 'image', ...(isUrl ? { url: s } : { path: s }) } as never);
    },
    media(kind: string, source: string, text?: string): Promise<boolean> {
      // ★ CodeRabbit：kind 必须一路带到发送通道，否则 video/voice/file 全被当图片发
      const src = String(source ?? '');
      if (!src) return Promise.resolve(false);
      const k = String(kind || 'image').toLowerCase();
      const isUrl = /^https?:\/\//i.test(src) || src.startsWith('qqbot-media://');
      const sent = self.sendMedia({
        kind: k,
        ...(isUrl ? { url: src } : { path: src }),
      } as never);
      // ★ 子代理审查 M4：第三个参数以前是**假参数**（塞进 payload 但没人读）。
      //   现在媒体发出去后补一条配文；媒体失败就不补（避免只发文字）。
      if (!text) return sent;
      return sent.then(async (ok) => {
        // ★ 子代理复核 m4：配文属纯文本，走 emit（preferText）而不是 send（会优先 markdown）
        if (ok) await self.emit!(String(text));
        return ok;
      });
    },
    identity: {
      // ★ 子代理复核 m5：出站 ctx **没有"当前发送者"的概念**，但原来 identity.user 是 undefined、
      //   identity 本身恒为真值 ⇒ 扩展写 `if (ctx.identity) ctx.identity.user.x` 直接 TypeError。
      //   这里给一个明确的空值对象：字段都在、值都是"没有"。
      user: { openid: '', name: '', isOwner: false },
      owners: Array.isArray(opts.owners) ? opts.owners.map(String) : [],
      ...(t
        ? {
            peer: {
              scope: String(t.scope ?? ''),
              peerId: String(t.peerId ?? t.targetId ?? ''),
              targetId: String(t.targetId ?? t.peerId ?? ''),
            },
          }
        : {}),
    },
    /**
     * 出站扩展的 KV。**兼容两种写法**（M1）：`load()` 整对象 / `load(k)` 单键；
     * `save(obj)` 整表 / `save(k,v)` 单键。
     *
     * ★ CodeRabbit #87（第 5 轮）：改成 **getter** —— 每次访问按"当前正在执行的扩展"算文件名。
     *   原来在对象字面量里立即求值、闭包里读 `state.extension`，而 `ctx.background()` 不阻塞链，
     *   后台任务真正跑的时候 `state.extension` 早就被恢复/被下一个扩展占用了 ⇒ 会写错文件。
     *   现在访问时才取：扩展名由 AsyncLocalStorage 传递（`background` / `transform` / `onSent`
     *   都会继承或显式包一层），**不是**靠临时改 state.extension。
     */
    get store() {
      // ★ 子代理复核 m4：没有 dataRoot 就别给 store —— 原来会给一个"能拿到但永远存不上"的对象，
      //   扩展以为存成功了（save 返回 false 却容易被忽略）。直接 undefined，让 `if (ctx.store)` 就能判断。
      if (!opts.dataRoot) return undefined;
      // ★ 优先 ALS（后台任务里也能拿到正确的扩展名），其次才是同步执行期的 state
      return storeForCached(currentExtName() || state.extension?.name || 'shared');
    },
    rewrite(newText: string): boolean {
      if (state.killed || isAborted()) return false;
      state.text = String(newText ?? '');
      self.text = state.text;
      // ★ 2026-11-29（CodeRabbit Major）：标记「主动改写」。调用方不能用「文本变没变」判断
      //   是否要提交 —— 单块回合里扩展 rewrite 的内容和原文一模一样，那种判断会把整条回复吞掉。
      state.rewritten = true;

      // 记下"是谁改的"（ALS 里就是当前扩展；不在扩展里时是空串，就保留上一个记到的）
      // ★ 记"所有改写过它的扩展"（数组，不是单值）：重发时要**全部跳过**。
      //   只记第一个是错的 —— 实机 report-relay.mjs 排在 turn-once.mjs 前面、
      //   它任何 phase 都会 rewrite()，于是"第一个"是 report-relay；
      //   而真正会在重发趟把正文再收走的是**后面的 turn-once** ⇒ 跳错人 = 整回合无输出。
      const _by = currentExtName();
      if (_by) {
        state.rewrittenBy = state.rewrittenBy ?? [];
        if (!state.rewrittenBy.includes(_by)) state.rewrittenBy.push(_by);
      }
      return true;
    },
    transform(fn): boolean {
      if (state.killed || isAborted() || self.phase !== 'send') return false;
      // ★ CodeRabbit 第 6 轮：用 ALS 里的扩展，而不是共享的 state.extension ——
      //   扩展调 next() 之后才登记变换时，state.extension 已指向下游扩展，
      //   记错归属会导致"变换抛错却熔断下游"。
      (state.transforms ??= []).push({ fn, extension: currentExt() ?? state.extension });
      return true;
    },
    annihilate(reason: string): boolean {
      if (isAborted()) return false;
      state.killed = true;
      state.reason = String(reason ?? '');
      return true;
    },
    setKeyboard(keyboard: unknown | null): boolean {
      if (state.killed || isAborted() || self.phase !== 'send') return false;
      if (keyboard === null || keyboard === undefined) {
        if (state.decorations) delete state.decorations.keyboard;
        return true;
      }
      (state.decorations ??= {}).keyboard = keyboard;
      return true;
    },
    setSuggestPrompt(items: ReadonlyArray<string | SuggestPromptItem> | null): boolean {
      if (state.killed || isAborted() || self.phase !== 'send') return false;
      if (items === null || items === undefined) {
        if (state.decorations) delete state.decorations.suggestPrompt;
        return true;
      }
      if (!Array.isArray(items)) return false;
      const norm = normalizeSuggestPromptItems(items);
      if (norm.length === 0) {
        if (state.decorations) delete state.decorations.suggestPrompt;
        return true;
      }
      (state.decorations ??= {}).suggestPrompt = norm;
      return true;
    },
    getConfig<T extends Record<string, unknown> = Record<string, unknown>>(defaults?: T): T {
      const out: Record<string, unknown> = defaults && typeof defaults === 'object' ? { ...defaults } : {};
      try {
        const root = String(opts.dataRoot ?? '').trim();
        if (!root) return out as T;
        const ext = currentExt() ?? state.extension;
        const rawId = ext?.file
          ? basename(ext.file).replace(/\.(mjs|js|cjs)$/i, '')
          : String(ext?.name ?? '');
        const safeId = sanitizeExtConfigId(rawId);
        if (!safeId) return out as T;
        const cfgFile = join(root, '.qqbot-extensions', '.state', 'ext-config', `${safeId}.json`);
        const raw = JSON.parse(readFileSync(cfgFile, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            if (!UNSAFE_CFG_KEYS.has(k)) out[k] = v;
          }
        }
      } catch {
        /* 没配置或坏 JSON 时静默回落 defaults */
      }
      return out as T;
    },
    async sendMedia(input): Promise<boolean> {
      if (isSilenced) {
        logger.debug?.('[ext-outbound] 当前回合处于静默态（silenced），已跳过 ctx.sendMedia');
        return false;
      }
      if (isForegroundAborted()) {
        logger.debug?.('[ext-outbound] 出站链已超时中止（signal.aborted），已跳过迟到的 ctx.sendMedia');
        return false;
      }
      // ★ 2026-11-24（CodeRabbit 第 6 轮 / CWE-200）：**只能用本 ctx 自己的 target**。
      //   上一版加了 `lastCtx?.target` 兜底 —— 那是**模块级、跨会话**的：扩展在后台任务里发消息时，
      //   若别的会话刚更新过 lastCtx，消息就发到别人那儿去了；而且它绕过 outboundLastCtxFallback 开关。
      //   `self.target` 就是"这条出站"的目标（= opts.target），足够覆盖多段回复；
      //   两者都空说明这条出站本就没有明确目标 ⇒ 交给 sendViaOutboundChannel 的 fail-closed 拒发。
      //   ⚠️ 例外：配置 `outboundLastCtxFallback` 打开时，sendViaOutboundChannel 内部仍会回落到 lastCtx
      //      （那是**全局开关**的语义，不属于 ctx 私自放宽）。
      const ownTarget = (t ?? self.target ?? undefined) as unknown;
      return sendViaOutboundChannel({ ...input }, { ...opts, target: ownTarget });
    },
    async send(text, o): Promise<boolean> {
      if (isSilenced) {
        logger.debug?.('[ext-outbound] 当前回合处于静默态（silenced），已跳过 ctx.send');
        return false;
      }
      if (isForegroundAborted()) {
        logger.debug?.('[ext-outbound] 出站链已超时中止（signal.aborted），已跳过迟到的 ctx.send');
        return false;
      }
      const ownTarget = (t ?? self.target ?? undefined) as unknown;
      const mergedOpts = { ...opts, target: ownTarget };
      // ★ issue #135：默认直发（保持旧行为）。传 `runChain: true` 才重投出站链，
      //   让下游扩展继续处理这段正文（详见 sendTextThroughChain 的注释）。
      if (!o?.runChain) {
        return sendViaOutboundChannel({ text: String(text ?? '') }, mergedOpts, o);
      }
      return sendTextThroughChain(String(text ?? ''), mergedOpts, o);
    },
    /**
     * ★★ 丢后台（2026-10-16 主人定的架构）★★
     *   把"选图/算分/发媒体"这类重活踢出出站链 —— **立刻返回、绝不 await**，
     *   正文照常按原速发出去，补图在后台独立跑（走 sendMedia 的"先被动后主动"通道）。
     *   任何异常都吞掉：后台任务的失败绝不允许影响任何人。
     */
    background(task: () => unknown): void {
      // ★ CodeRabbit #87（第 5 轮）：后台任务靠 AsyncLocalStorage 继承扩展名（见 currentExtName），
      //   **不要**在这里临时改 state.extension —— 那是共享可变状态，两个扩展的后台任务会互相覆盖。
      // ★ 2026-12-19：若调用时前台链尚未超时，则通过 inBackgroundAls 标记为“已脱钩后台任务”，
      //   防止下游慢扩展超时把上游早已合法放行的后台配图误杀；已超时后再调 background 则直接忽略。
      if (isForegroundAborted()) return;
      try {
        void Promise.resolve()
          .then(() => inBackgroundAls.run(true, task))
          .catch((err: unknown) => {
            try {
              logger.warn?.(
                `[ext-outbound] 后台任务失败(已忽略): ${err instanceof Error ? err.message : String(err)}`,
              );
            } catch {
              /* 连日志都失败也不能抛 */
            }
          });
      } catch {
        /* 连调度都失败也不能抛 */
      }
    },
    note(msg: string): void {
      try {
        logger.debug?.(`[ext-outbound] ${msg}`);
      } catch {
        /* 日志失败不影响主链 */
      }
    },
  };
  return self;
}

/** 一条出站的执行结果 */
export interface OutboundRunResult {
  /** 最终要发的正文（可能被扩展改写） */
  text: string;
  /**
   * ★ 2026-11-29：扩展**主动调过** `ctx.rewrite()`。
   *
   * 判断"这次改写要不要真的发出去"请看它，**别看 text 有没有变** ——
   * 单块回合里扩展 rewrite 的内容与原文相同，用"变了才发"会把整条回复吞掉。
   */
  rewritten?: boolean;
  /** 真正改写正文的扩展名（见 OutboundChainState.rewrittenBy）：调用方据此"跳过它自己"避免二次收走 */
  rewrittenBy?: string[];
  /** 变换后的消息（省略时沿用 text） */
  messages?: OutboundMessage[];
  /** ★ 2026-12-19：扩展挂载的附加装饰（keyboard / suggestPrompt），仅非空时存在 */
  decorations?: OutboundDecorations;
  /** 是否被消灭（调用方应**跳过发送**） */
  killed: boolean;
  /** 消灭原因（诊断用） */
  reason: string;
  /** 跑过的扩展数 */
  ran: number;
}

/**
 * 依次跑出站链（文件名升序，与 inbound 同款"链式 + 幂等 next"）。
 *
 * 语义（**与 inbound 对齐**）：
 *   · `next()` **幂等**：误调两次只算第一次；
 *   · `next()` 一定被 await（扩展忘 await 时引擎替它 await）；
 *   · 扩展**不调 next() 且没 annihilate** ⇒ 引擎替它放行（防新手卡死链）+ 记 warn；
 *   · `annihilate()` 之后**即便又调了 next() 也不再往下走**。
 */
// ── ★ issue #135 / CodeRabbit #136 第 4 条复审：`ctx.send({ runChain })` 的重入状态 ──
//   三条安全线 + 一条**总量预算**：
//     ① **自动跳过调用方自己** —— 否则 A 调 send(runChain) → 链又跑 A → 无限递归；
//     ② AsyncLocalStorage 记**重入深度**，超过 RUN_CHAIN_DEPTH_LIMIT 直接放弃；
//     ③ **不碰 sendRichOutbound** —— 它有按 peer 串行的队列锁，在 send 阶段同步 await
//        会和外层自己死锁（哈基米 2026-12-12 定位）。这里只调纯内存的 runOutboundChain；
//     ④ ★ 2026-12-13（CodeRabbit 复审发现）**每个根调用共享一份补发总量预算**。
//        光有深度上限挡不住「兄弟分支相乘」：每层都往不同分支各补发一次，
//        深度仍只等于"沿途扩展数"，条数却是乘积 —— 实测（本仓 2026-12-13）
//        3 个扩展各拆 2 段 ⇒ 一条回复变 **78 条**，5 个扩展 ⇒ **6330 条**，
//        深度上限 8 在这个数量级上形同虚设。
//        预算**沿 AsyncLocalStorage 调用链传递**，绝不用进程级全局变量 ——
//        两个 bot 实例 / 两条消息并发时会互相吃配额（维护手册 §11.24 同款坑）。
interface RunChainState {
  /** 重入深度：0 = 根链本身，1 = 第一次补发子链 */
  depth: number;
  /** 本次根调用沿途已跳过的扩展（防止 A→B→A 反跳） */
  skip: Set<string>;
  /** 本次根调用所有子链**共享**的补发配额；引用相等 ⇒ 兄弟分支一起消耗 */
  budget: {
    used: number;
    limit: number;
    /**
     * ★ 2026-12-13（Gemini 复审）：配额打满后**只告警一次**。
     *   预算打满时，已经进栈的外层兄弟分支还会各自把剩下的
     *   `ctx.send({ runChain: true })` 走一遍检查 ⇒ 3 个扩展各拆 2 段就会连打几十条
     *   一模一样的 warn。只钉一个布尔位，不动预算语义。
     */
    warned?: boolean;
  };
}
const RUN_CHAIN_DEPTH_LIMIT = 8;
/**
 * 一次根调用最多允许几次「补发子链」（= 几次 `ctx.send({ runChain: true })`）。
 * 注意口径：**不是最终发出的消息条数** —— 单次补发的正文里若有多段
 * `[MEDIA:]` 或被 `ctx.transform` 拆成多段，实际发出的段数会多于这个数（线性，不危险）。
 */
const RUN_CHAIN_MAX_SENDS = 20;
const runChainAls = new AsyncLocalStorage<RunChainState>();

/**
 * 出站链入口（对外签名不变）。
 *
 * ★ 2026-12-13：内部拆成「建立根状态」+「跑链」两步 —— 根状态（深度 0 + 共享配额）
 *   必须在这里建立：扩展 A 在**外层链**里连续两次 `ctx.send({ runChain: true })` 时，
 *   若每次各开一份配额，兄弟分支的总量又不受控了。
 */
export function runOutboundChain(text: string, opts: RunOutboundOptions = {}): Promise<OutboundRunResult> {
  // 已在某次根调用里（子链重投）⇒ 复用现有状态，别再开一份
  if (runChainAls.getStore()) return runOutboundChainImpl(text, opts);
  return runChainAls.run(
    { depth: 0, skip: new Set<string>(), budget: { used: 0, limit: RUN_CHAIN_MAX_SENDS } },
    () => runOutboundChainImpl(text, opts),
  );
}

async function runOutboundChainImpl(text: string, opts: RunOutboundOptions = {}): Promise<OutboundRunResult> {
  // ★ 配置兜底：挂载点（transport 层）只关心正文，拿不到 dataRoot/logger 是常态
  //   ⇒ 这里用启动时 `configureOutboundExtensions()` 记住的那份补上，
  //     扩展的 `ctx.dataRoot` / `ctx.logger` 才不会空（示范"读表情包库"就靠它）。
  const senderObj = (opts as { sender?: unknown }).sender;
  const bucket = bucketOf(senderObj);
  // 渠道提供器优先按实际发送实例隔离：1) 显式 opts.channel；2) 绑定在 sender 上的 ownerChannel；
  // 3) sender 自带的动态 channelInfo()；4) 同 dataRoot 桶兜底
  const senderLevelChannel: ChannelInfoOrProvider | undefined = (() => {
    if (senderObj && typeof senderObj === 'object') {
      const bound = ownerChannel.get(senderObj);
      if (bound !== undefined) return bound;
      const dyn = (senderObj as { channelInfo?: () => ChannelInfo }).channelInfo;
      if (typeof dyn === 'function') return () => dyn.call(senderObj);
    }
    return bucket?.cfg.channel;
  })();
  const merged: RunOutboundOptions = {
    // ★ issue #135：把桶里接好的 kernel / cwd 带进 ctx。
    //   注意顺序 —— 必须放在 `...opts` **之前**，让调用方显式传的值优先，
    //   否则「外层特意指定别的 ctx」会被桶里的盖掉。
    ...(bucket?.cfg.kernel !== undefined ? { kernel: bucket.cfg.kernel } : {}),
    ...(bucket?.cfg.cwd !== undefined ? { cwd: bucket.cfg.cwd } : {}),
    ...(senderLevelChannel !== undefined ? { channel: senderLevelChannel } : {}),
    ...(bucket?.cfg.dataRoot ? { dataRoot: bucket.cfg.dataRoot } : {}),
    ...(bucket?.cfg.logger ? { logger: bucket.cfg.logger } : {}),
    // ★ 2026-11-15：出站扩展也要能发**按钮卡片**、调官方 API（`/会话列表` 那种 msg_type:2），
    //   而 apiCall 原来只给了入站/命令/工具三套，出站这边漏了 ⇒ ctx.apiCall 恒为 undefined。
    ...(bucket?.cfg.apiCall ? { apiCall: bucket.cfg.apiCall } : {}),
    ...opts,
  };
  // ★ issue #135 边界：`...opts` 是整体展开 —— 如果调用方**显式**传了
  //   `{ kernel: undefined }`（比如按位置构造对象时留了空位），会把上面接好的线抹掉。
  //   「没传」和「传了 undefined」在 TS 里都是 undefined，这里统一按「没传」处理。
  if (merged.kernel === undefined && bucket?.cfg.kernel !== undefined) {
    merged.kernel = bucket.cfg.kernel;
  }
  if (merged.cwd === undefined && bucket?.cfg.cwd !== undefined) {
    merged.cwd = bucket.cfg.cwd;
  }
  if (merged.channel === undefined && senderLevelChannel !== undefined) {
    merged.channel = senderLevelChannel;
  }
  const logger = merged.logger ?? ({ info() {}, warn() {}, debug() {}, error() {} } as unknown as Logger);
  // ★ P1：多实例且查不到归属 ⇒ exts 为空 = **直通**（fail-closed，绝不拿别人的扩展规则处理这条消息）
  const exts = bucket?.loaded ?? [];
  if (exts.length === 0) return { text, killed: false, reason: '', ran: 0 };

  const state: OutboundChainState = { text: String(text ?? ''), killed: false, reason: '' };
  const ctx = makeOutboundCtx(state.text, merged, state);
  lastCtx = ctx;
  active += 1;
  try {
    let i = 0;
    let ran = 0;
    // ★ 2026-12-01：本次要跳过的扩展名（见 RunOutboundOptions.skipExtensions）
    const skipSet = new Set(
      (Array.isArray(merged.skipExtensions) ? merged.skipExtensions : []).map((x) => String(x)),
    );
    const next = async (): Promise<void> => {
      if (state.killed || merged.signal?.aborted) return; // 消灭或超时中止后链停
      if (i >= exts.length) return;
      const ext = exts[i++];
      if (!ext) return; // 开了 noUncheckedIndexedAccess ⇒ 索引取出来可能是 undefined
      // 名单里的扩展直通（不调用、不计 ran、不碰熔断）
      if (skipSet.has(String(ext.name ?? ''))) return next();
      ran += 1;
      if ((breaker.get(ext.name) ?? 0) >= BREAKER_LIMIT) return next(); // 已停用 ⇒ 跳过
      // 幂等：同一层重复调用 next 只算第一次
      let called = false;
      const onceNext = async (): Promise<void> => {
        if (called) return;
        called = true;
        await next();
      };
      const previousExtension = state.extension;
      state.extension = ext;
      try {
        // ★ 用 ALS 标记"这段异步调用链属于哪个扩展"——ctx.store / background 都靠它
        await extAls.run(ext, () => ext.middleware(ctx, onceNext));
        if (!called && !state.killed && !merged.signal?.aborted) {
          // 既没调 next 也没消灭 ⇒ 替它放行（与 inbound 的"rescue"同语义），并记一笔
          logger.warn(`[ext-outbound] ${ext.name} 既没调 next() 也没 annihilate()，已替它放行`);
          await next();
        }
      } catch (err) {
        if (merged.signal?.aborted) {
          // 宿主硬超时主动 abort 导致的 fetch/等待中断不计入扩展熔断，避免 5 次网络抖动永久停用健康扩展
          logger.warn(
            `[ext-outbound] ${ext.name} 因出站链超时中止(不计熔断): ${err instanceof Error ? err.message : String(err)}`,
          );
        } else {
          const n = noteBreaker(ext.name, logger);
          logger.warn(
            `[ext-outbound] ${ext.name} 执行出错（第 ${n} 次，不影响出站）: ${err instanceof Error ? err.message : String(err)}`,
          );
          // 出错 ⇒ 放行（宁可不改，也不能把消息弄丢）
          if (!state.killed) await next();
        }
      } finally {
        state.extension = previousExtension;
      }
    };
    await next();
    let messages: OutboundMessage[] | undefined;
    if (!state.killed && !merged.signal?.aborted && state.transforms?.length) {
      messages = [{ text: state.text, kind: ctx.kind, source: ctx.source }];
      for (const { fn, extension } of state.transforms) {
        if (extension && (breaker.get(extension.name) ?? 0) >= BREAKER_LIMIT) continue;
        try {
          // ★ CodeRabbit 第 6 轮：变换是**链尾**才执行的，那时早已退出该扩展的 ALS 作用域 ⇒
          //   变换里调 ctx.store 会读到 shared 文件。这里用"登记它的扩展"重新建作用域。
          const runTransform = (message: OutboundMessage): unknown => {
            const out = fn(message) as unknown;
            // ★ 2026-11-15（issue #62）：**返回值必须校验**。
            //   扩展很容易把变换写成 `async (m) => ...`（想读个文件/查个词库），
            //   而 `flatMap` 不会等待 Promise ⇒ 它会把这个 Promise 当成"一条消息"塞进列表，
            //   transport 随后读 `msg.text` 得到 undefined ⇒ **整条消息变成空字符串发不出去**，
            //   而且不进 catch（Promise 没 reject）、不计熔断、扩展自己也收不到失败回调。
            //   这里把它变成一次**明确的异常**：走下面现成的 catch（warn + 熔断 + 保留原消息）。
            if (out !== null && out !== undefined && typeof (out as { then?: unknown }).then === 'function') {
              throw new Error('transform 必须同步返回，不能返回 Promise（去掉 async）');
            }
            if (out === null || out === undefined) return [];
            const list = Array.isArray(out) ? out : [out];
            // 逐条校验：必须是对象且 text 是字符串 —— 否则 transport 那边同样会炸
            return list.filter((m): m is OutboundMessage => {
              if (!m || typeof m !== 'object') return false;
              const text = (m as { text?: unknown }).text;
              if (typeof text !== 'string') return false;
              return true;
            });
          };
          messages = messages.flatMap((message) =>
            (extension ? extAls.run(extension, () => runTransform(message)) : runTransform(message)) as OutboundMessage[],
          );
        } catch (err) {
          if (extension) noteBreaker(extension.name, logger);
          logger.warn(`[ext-outbound] ${extension?.name ?? 'transform'} 内容变换失败，保留本次变换前的消息: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const finalDec = !state.killed && !merged.signal?.aborted ? snapshotDecorations(state.decorations) : undefined;
    return {
      text: state.text,
      killed: state.killed,
      reason: state.reason,
      ran,
      ...(state.rewritten ? { rewritten: true } : {}),
      ...(state.rewrittenBy && state.rewrittenBy.length > 0 ? { rewrittenBy: state.rewrittenBy } : {}),
      ...(messages ? { messages } : {}),
      ...(finalDec ? { decorations: { ...finalDec } } : {}),
    };
  } finally {
    active -= 1;
  }
}

/**
 * ★★ 回合结束钩子（2026-10-16 主人定）★★
 *
 * 挂载点：`transport/outbound.ts` 的 `turn/end` —— 在 `buffer.flush()` 之后、
 * 与 passive 收尾（`maybeResendLastBlock`）**同一时机**。传进来的 `lastText`
 * 就是 `turnBlocks.last`，**是这一回合权威的最后一块正文**。
 *
 * 为什么需要它：一段 assistant 回复可能包含"正文 → 工具调用 → 正文"多段，
 * 每段都各走一次 `sendRichOutbound`。若把配图挂在入口（phase='send'），
 * 第一段就会被当成本回合正文拿去判定 —— **错得离谱**（主人 2026-10-16 实测抓到）。
 *
 * 扩展怎么写：在 `onOutbound(ctx, next)` 里判 `ctx.phase === 'turnEnd'` ⇒ 做配图；
 * `phase === 'send'` ⇒ 只做改写/消灭（或直接 `next()`）。
 */
export async function runOutboundTurnEnd(
  lastText: string,
  opts: RunOutboundOptions = {},
): Promise<OutboundRunResult> {
  // 复用同一条链：只是把 phase 标成 turnEnd、并声明"这就是最后一块"
  return runOutboundChain(lastText, { ...opts, phase: 'turnEnd', isLastChunk: true });
}

// ─────────────────── 供其他扩展调用的"出站操控器" ───────────────────

/**
 * 直接经"先被动后主动"通道发一条东西。
 *
 * ⚠️ 这条通道**不跑出站扩展链**（否则自己发的又会被自己拦，形成回环）；
 *    要走链请用 {@link runOutboundChain}。
 */
export async function sendViaOutboundChannel(
  payload: { text?: string; path?: string; url?: string; kind?: string; decorations?: OutboundDecorations },
  opts: RunOutboundOptions = {},
  sendOpts: { adaptive?: boolean; preferText?: boolean } = {},
): Promise<boolean> {
  const ownerObj = (opts.sender ?? lastCtx?.sender ?? null) as object | null;
  const allowFallback = ownerObj ? fallbackByOwner.get(ownerObj) === true : false;
  // ★ CodeRabbit #80（第 2 轮）：**sender 始终可以回落** —— 它是"机器人的发送器"，不涉及"发给谁"，
  //   跨会话用同一个 sender 不会串台。只有 **target** 才必须 fail-closed。
  //   否则显式给了 target 的调用（如全局 send 包装只传 target 不传 sender）会因缺 sender 被拒发。
  const sender = (opts.sender ?? lastCtx?.sender ?? null) as {
    sendText?: (t: unknown, c: string) => Promise<unknown>;
    sendMarkdown?: (t: unknown, c: string) => Promise<unknown>;
    sendDecorated?: (t: unknown, c: string, d: OutboundDecorations, signal?: AbortSignal) => Promise<unknown>;
    sendMarkdownWithKeyboard?: (t: unknown, c: string, kb: unknown) => Promise<unknown>;
    /** ⚠️ 真实签名是**三个参数**：`sendMedia(target, kind, { url } | { localPath })` */
    sendMedia?: (t: unknown, k: string, s: { url?: string; localPath?: string }) => Promise<unknown>;
  } | null;
  const target = (opts.target ?? (allowFallback ? lastCtx?.target : null) ?? null) as Record<string, unknown> | null;
  if (!sender || !target) {
    // ★ 2026-11-21（issue #78）：没有明确 target 就**拒发**（除非显式开了回落）。
    //   以前这里静默回落到 lastCtx ⇒ 并发会话串台；现在至少留一行日志，便于发现"扩展少传了 target"。
    rejectedNoTarget += 1;
    if (rejectedNoTarget === 1 || rejectedNoTarget % 200 === 0) {
      const { logger } = opts;
      const warn = logger && typeof logger.warn === 'function' ? logger.warn.bind(logger) : undefined;
      warn?.(`[ext-outbound] 拒绝发送：调用方没给 target（第 ${rejectedNoTarget} 次；outboundLastCtxFallback=${allowFallback}）`);
    }
    return false;
  }

  const body = String(payload.text ?? payload.path ?? payload.url ?? '');
  // ★ 子代理复核 m1：只判 `!body` 挡不住纯空白（`emit('   ')` 会真的发一条空格消息）。
  //   用 trim 判空，但**内容本身不 trim**（路径里可能有合法空格）。
  if (!body.trim()) return false;

  // ── 先被动：用 target 自带 msgId ──
  const passive = target;
  // ── 后主动：摘掉 msgId / eventId（不等它失败；与 session-watch 的"适配主动"同口径）──
  const strip = (): Record<string, unknown> => {
    const t2: Record<string, unknown> = { ...target };
    for (const k of ['msgId', 'msg_id', 'messageId', 'referenceMessageId', 'eventId', 'event_id']) delete t2[k];
    return t2;
  };

  // ⚠️ 2026-10-16 修（真机首次实测暴露）：原来只传了 `(target, payload)` ——
  //   `QQBotSender.sendMedia` 要的是 `(target, kind, source)`，参数错 ⇒ 抛错 ⇒ 被 catch 吞掉
  //   ⇒ 现象是"出站扩展装上了、但一张图都发不出来"。**改扩展时务必核对宿主接口签名。**
  const isMedia = !!(payload.path || payload.url);
  const mediaKind = String(payload.kind || 'image');
  const mediaSource = payload.url ? { url: String(payload.url) } : { localPath: String(payload.path ?? '') };
  let uncertainErr = false;
  const isFgAborted = (): boolean => opts.signal?.aborted === true && inBackgroundAls.getStore() !== true;
  const trySend = async (tg: unknown): Promise<boolean> => {
    if (isFgAborted()) return false;
    try {
      if (isMedia) {
        if (typeof sender.sendMedia !== 'function') return false;
        await sender.sendMedia(tg, mediaKind, mediaSource);
        return true;
      }
      const dec = payload.decorations;
      if (hasDecorations(dec)) {
        const tgScope = String((tg as { scope?: unknown } | null)?.scope ?? '');
        const effDec: OutboundDecorations = {
          ...(dec!.keyboard !== undefined ? { keyboard: dec!.keyboard } : {}),
          ...(tgScope === 'c2c' && Array.isArray(dec!.suggestPrompt) && dec!.suggestPrompt.length > 0
            ? { suggestPrompt: dec!.suggestPrompt }
            : {}),
        };
        if (hasDecorations(effDec)) {
          if (typeof sender.sendDecorated === 'function') {
            const fgSignal = inBackgroundAls.getStore() === true ? undefined : opts.signal;
            await sender.sendDecorated(tg, String(payload.text ?? ''), effDec, fgSignal);
            return !isFgAborted();
          }
          if (effDec.keyboard !== undefined && typeof sender.sendMarkdownWithKeyboard === 'function') {
            try {
              await sender.sendMarkdownWithKeyboard(tg, String(payload.text ?? ''), effDec.keyboard);
              return true;
            } catch (kbErr) {
              if (isUncertainNetworkError(kbErr)) {
                uncertainErr = true;
                return false;
              }
              if (isFgAborted()) return false;
              /* 明确拒绝时降级普通发送 */
            }
          }
        }
      }
      if (isFgAborted()) return false;
      // ★ 2026-11-24（子代理复核 Major）：preferText 让"纯文本"语义走同一条入口；
      //   生产 sender 没有 sendText ⇒ 自动降级到下面的 sendMarkdown。
      if (sendOpts.preferText && typeof sender.sendText === 'function') {
        await sender.sendText(tg, String(payload.text ?? ''));
        return true;
      }
      if (typeof sender.sendMarkdown === 'function') {
        await sender.sendMarkdown(tg, String(payload.text ?? ''));
        return true;
      }
      if (typeof sender.sendText === 'function') {
        await sender.sendText(tg, String(payload.text ?? ''));
        return true;
      }
      return false;
    } catch (err) {
      if (isUncertainNetworkError(err)) uncertainErr = true;
      return false;
    }
  };

  if (await trySend(passive)) return true;
  if (uncertainErr || sendOpts.adaptive === false || isFgAborted()) return false;
  return trySend(strip()); // 仅在明确拒绝且未中止时主动兜底，不确定网络错绝不重发
}

// ── ★ issue #135：`ctx.send({ runChain: true })` 的实现 ─────────────────────
//   「拆条补发」默认绕过出站链（`sendViaOutboundChannel` 是**最终发送**，不跑链），
//   所以扩展 A 拆条后补发的后续分条，扩展 B（如 01-meme-to-media）看不到 ⇒
//   `[表情:]` / `[MEDIA:]` 原样当文本发出去。
//
//   这里提供显式开关：
//     · 默认 false，老扩展行为**一个字节都不变**；
//     · 开 true 时重投一次 `runOutboundChain`（phase 固定 'send'），跑完再拆段发送。
//
//   四条安全线（状态定义见上方 {@link RunChainState}）：
//     ① 自动跳过调用方自己；② 重入深度上限；③ 不碰 sendRichOutbound（队列锁会自锁）
//     ④ 每个根调用共享的补发总量预算 —— 挡住「兄弟分支相乘」

/**
 * 把 `text` 重新投回出站链，然后把结果按 `parseOutbound` 拆段逐条发送。
 *
 * ⚠️ `sendViaOutboundChannel` 只认 `{ text }` / `{ path|url, kind }`，**不解析 `[MEDIA:]`** ——
 *   直接把它传过去只会把方括号字面量当文本发出去，所以必须在这里拆段。
 */
async function sendTextThroughChain(
  text: string,
  opts: RunOutboundOptions,
  sendOpts: { adaptive?: boolean; preferText?: boolean; skipExtensions?: readonly string[] },
): Promise<boolean> {
  const parent = runChainAls.getStore();
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > RUN_CHAIN_DEPTH_LIMIT) {
    try {
      opts.logger?.warn?.(`[ext-outbound] ctx.send({ runChain }) 重入超过 ${RUN_CHAIN_DEPTH_LIMIT} 层，已放弃本次补发`);
    } catch {
      /* 日志失败也不能抛 */
    }
    return false;
  }

  // ★ 补发总量预算（CodeRabbit #136 第 4 条）：兄弟分支**共享同一个 budget 对象**，
  //   所以「每层各补发 2 次」这类乘法在这里被截住 —— 深度上限只管层数，管不住乘积。
  const budget = parent?.budget ?? { used: 0, limit: RUN_CHAIN_MAX_SENDS };
  if (budget.used >= budget.limit) {
    // 已进栈的兄弟分支会各自再走一遍这里 ⇒ 只告警一次，否则同样的 warn 刷几十行
    if (!budget.warned) {
      budget.warned = true;
      try {
        opts.logger?.warn?.(
          `[ext-outbound] ctx.send({ runChain }) 补发次数已达上限 ${budget.limit} 次，后续补发已放弃（防分支相乘刷屏）`,
        );
      } catch {
        /* 日志失败也不能抛 */
      }
    }
    return false;
  }
  budget.used += 1;

  // 累积跳过名单：上游跳过的 + **外层 opts.skipExtensions** + 调用方追加的 + 自己
  //   ⚠️ 必须并上 `opts.skipExtensions` —— 比如 turnEnd 重发趟会用
  //   `{ skipExtensions: by }` 屏蔽 turn-once，子链若不带上就会让它复活。
  //   ⚠️ 三处都用 Array.isArray 防御：JS 扩展误传字符串时，`for...of` 会把它拆成单个字符。
  const skip = new Set<string>(parent?.skip ?? []);
  for (const x of Array.isArray(opts.skipExtensions) ? opts.skipExtensions : []) skip.add(String(x));
  for (const x of Array.isArray(sendOpts.skipExtensions) ? sendOpts.skipExtensions : []) skip.add(String(x));
  const me = currentExtName();
  if (me) skip.add(me);

  // ★ 2026-12-19：仅已脱钩到 ctx.background() 的子链剥离父链 signal/deadlineMs；
  //   前台同步调用 ctx.send(..., { runChain: true }) 的子链必须继承父链信号，并在返回与每段发送前复查中止状态。
  const inBg = inBackgroundAls.getStore() === true;
  const childOpts: RunOutboundOptions = inBg
    ? (() => {
        const { signal: _parentSig, deadlineMs: _parentDl, ...rest } = opts;
        return rest;
      })()
    : opts;
  const result = await runChainAls.run({ depth, skip, budget }, () =>
    runOutboundChain(text, {
      ...childOpts,
      phase: 'send',
      // ★ 子链要清掉外层脏上下文：
      //   `segments` 是**外层原文**解析出来的，跟这次补发的 text 不是一回事；
      //   `isLastChunk` 只在 turnEnd 为 true，子链跑的是 send 阶段，带进去会误导扩展。
      isLastChunk: false,
      segments: parseOutbound(text),
      skipExtensions: [...skip],
    }),
  );
  if (result.killed || (!inBg && opts.signal?.aborted)) return false;

  // ⚠️ 判 `!== undefined` 而不是 `.length`：下游用 `ctx.transform(() => null)` / `[]`
  //   明确丢弃这条时，返回的是 `killed: false, messages: []`。按 length 判会把
  //   `messages: []` 当成"没有 messages"回退到 `result.text`，**把被丢弃的原文发出去**。
  const bodies = (
    result.messages !== undefined
      ? result.messages.map((m) => String(m.text ?? ''))
      : [String(result.text ?? '')]
  ).filter((s) => s.trim());
  if (bodies.length === 0) return false;

  // 只挑 sendViaOutboundChannel 认识的字段（它不认 runChain/skipExtensions）
  const chOpts = { adaptive: sendOpts.adaptive, preferText: sendOpts.preferText };
  // 相对路径解析兜底：外层没传 cwd 时回落到本桶配置的（与 ctx.image/ctx.media 同源）
  const mediaCwd = opts.cwd ?? bucketOf(opts.sender)?.cfg.cwd;
  let any = false;

  const parsedSteps = bodies.flatMap((body) => parseOutbound(body));
  let lastTextStepIdx = -1;
  for (let idx = parsedSteps.length - 1; idx >= 0; idx--) {
    const s = parsedSteps[idx]!;
    if (s.type === 'text' && stripDirectives(s.text)) {
      lastTextStepIdx = idx;
      break;
    }
  }
  for (let idx = 0; idx < parsedSteps.length; idx++) {
    if (!inBg && opts.signal?.aborted) break;
    const seg = parsedSteps[idx]!;
    if (seg.type === 'text') {
      // 过 stripDirectives：去 [RECALL]/[rf:] 残留 + 去首尾空白（与 sendRichOutbound 同口径）
      const clean = stripDirectives(seg.text);
      const dec = idx === lastTextStepIdx && result.decorations ? result.decorations : undefined;
      if (clean && (await sendViaOutboundChannel({ text: clean, ...(dec ? { decorations: dec } : {}) }, childOpts, chOpts))) any = true;
    } else {
      // `qqbot-media://` 是素材引用协议，不是相对路径 —— 直接当 url 传，
      // 否则 resolveSource 会把它拼到 cwd 上变成一个不存在的文件路径。忽略大小写。
      const isMediaRef = /^qqbot-media:\/\//i.test(seg.source);
      const resolved = isMediaRef
        ? ({ kind: 'url', url: seg.source } as const)
        : resolveSource(seg.source, mediaCwd);
      const payload =
        resolved.kind === 'url'
          ? { url: resolved.url, kind: seg.kind }
          : { path: resolved.path, kind: seg.kind };
      if (await sendViaOutboundChannel(payload, childOpts, chOpts)) any = true;
    }
  }
  return any;
}

// ── ★ 2026-10-16 主人定：给扩展提供「本地小模型语义打分」 ──────────────────
//   之前示范扩展只能用字符 bigram（只有字面重合，语义很差）。
//   插件里本来就有本地小模型（features/local-embed.ts，智能回复/价值评分在用），
//   这里把它包一层暴露出去：没下模型 / 加载失败 ⇒ 返回 null，扩展自行回落 bigram。

/** 小模型是否可用（同步探测，不加载） */
function embedderAvailable(): boolean {
  try {
    // 懒探测：真正的可用性在 embedPassages 里判；这里只回答"配置上有没有开"
    return true;
  } catch {
    return false;
  }
}

/**
 * passage 向量缓存：**文本 → 向量**（模块级，进程内长期有效）。
 *
 * ⚠️ 为什么必须有它（2026-10-16 专家团结论）：出站扩展要改成"**全库扫** 1891 张"，
 *   而不是随机抽 300。若每回合都把 1891 条文本重新喂模型，那是每回合一次全库编码 —— 太慢。
 *   而表情包的 tags/desc 是**静态文本**，编码一次就该复用（改了描述自然 miss 重算）。
 *   上限 5000 条，超了整体清空（表情包库 1891 条远远够用）。
 */
const passageVecCache = new Map<string, number[]>();
const PASSAGE_CACHE_MAX = 5000;

/**
 * 用本地小模型给 `passages` 逐条与 `query` 算余弦相似度。
 * 返回 `null` = 模型不可用（**扩展应回落自己的算法**，绝不抛）。
 */
async function embedScores(query: string, passages: string[]): Promise<number[] | null> {
  if (!query || !Array.isArray(passages) || passages.length === 0) return null;
  try {
    const { createLocalEmbedder } = await import('./local-embed.js');
    const e = createLocalEmbedder({ ...(buckets.get(fallbackKey)?.cfg.logger ? { logger: buckets.get(fallbackKey)!.cfg.logger } : {}) });
    if (!e.available()) return null;

    // ★★ 2026-12-08（CodeRabbit Minor）：**先把 query 编码一次，再读嵌入模式**。
    //   首次调用往往落在模型预热完成之前：那时 `currentMode()` 还是 `'pending'`，
    //   拿它当缓存键 ⇒ 这一整批 passage 向量被存成 `pending|原文`；等模式落定成
    //   `model` / `lexical`，同一批文本**全部 miss** ⇒ 白白多做一次全库编码，
    //   而且缓存里同时留了两套一模一样的向量（PASSAGE_CACHE_MAX 提早被打满）。
    //   embedQuery 内部会 await load()，加载结束模式就定了 —— 之后的调用
    //   currentMode() 稳定，缓存照常命中。
    const q = await e.embedQuery(query);
    if (!q) return null;

    // ★ Batch 2.8①：缓存键前置嵌入模式（同 local-signals），否则 model ↔ lexical 切换后复用错向量
    //   ⚠️ 前缀只进 Map 键，**送进模型的必须是原文**。混进文本会污染向量：
    //      lexical 是字符 n-gram，"model|" 会被当内容算进哈希，而 query 侧没有它
    //      ⇒ 两边空间错开、余弦整体被拉平，表现为"分数总在 0.3 附近、怎么调阈值都不准"。
    const mode = e.currentMode();
    if (mode === 'pending') return null;
    const raw = passages.map((s) => String(s ?? ''));
    const keyOf = (s: string): string => mode + '|' + s;
    const keys = raw.map(keyOf);
    // 只对**没缓存过**的文本编码 —— 全库扫的关键：稳态下每回合只编码 query 自己
    // 空 passage 直接跳过（原来靠 `k && ` 过滤空串，加前缀后 "model|" 恒真，得显式判 s）
    const rawByKey = new Map<string, string>();
    for (const s of raw) if (s) rawByKey.set(keyOf(s), s);
    const missKeys = [...rawByKey.keys()].filter((k) => !passageVecCache.has(k));
    if (missKeys.length) {
      const vecs = await e.embedPassages(missKeys.map((k) => rawByKey.get(k) as string));
      if (!vecs || e.currentMode() !== mode) return null;
      if (passageVecCache.size + missKeys.length > PASSAGE_CACHE_MAX) passageVecCache.clear();
      for (let i = 0; i < missKeys.length; i++) {
        const v = vecs[i];
        if (v) passageVecCache.set(missKeys[i] as string, v);
      }
    }
    if (e.currentMode() !== mode) return null;

    const dot = (a: number[], b: number[]): number => {
      let s = 0;
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i++) s += (a[i] as number) * (b[i] as number);
      return s;
    };
    const norm = (v: number[]): number => Math.sqrt(dot(v, v)) || 1;
    const qn = norm(q);
    return keys.map((k) => {
      const p = passageVecCache.get(k);
      return p ? dot(q, p) / (qn * norm(p)) : 0;
    });
  } catch {
    return null; // 模型炸了也不能影响出站
  }
}

/**
 * 其他扩展获取"出站操控器"的入口（`globalThis[OUTBOUND_API_KEY]`）。
 *
 * 用法（任何扩展里）：
 * ```js
 * const ob = globalThis[Symbol.for('im-qqbot.outbound')];
 * await ob?.send('补一句', { adaptive: true });
 * await ob?.sendMedia({ path: 'D:/pics/a.png' });
 * const target = ob?.last()?.target;   // 往"刚才那个会话"发
 * const scores = await ob?.embed('正文', ['标签A', '标签B']);  // 本地小模型语义分（可为 null）
 * ```
 */
export function installOutboundApi(): void {
  const g = globalThis as Record<symbol, unknown>;
  g[OUTBOUND_API_KEY] = {
    version: 1,
    /** 发文本（先被动后主动） */
    send: (text: string, opts?: { adaptive?: boolean; target?: unknown; sender?: unknown }) =>
      sendViaOutboundChannel({ text: String(text ?? '') }, { target: opts?.target, sender: opts?.sender }, opts ?? {}),
    /** 发媒体（先被动后主动） */
    sendMedia: (input: { path?: string; url?: string; text?: string }, opts?: { target?: unknown; sender?: unknown }) =>
      sendViaOutboundChannel(input, { target: opts?.target, sender: opts?.sender }),
    /**
     * ★ 本地小模型的**语义相似度**打分：`embed(query, passages) → number[] | null`。
     *   顺序与 passages 一一对应；`null` = 模型不可用（扩展请回落自己的算法）。
     */
    embed: (query: string, passages: string[]) => embedScores(query, passages),
    /** 小模型是否"应当可用"（真正可用性看 embed() 是否返回 null） */
    embedAvailable: () => embedderAvailable(),
    /** 最近一次出站的 ctx（含 target） */
    last: () => lastOutboundCtx(),
    /** 当前是否在跑出站链 */
    active: () => outboundActive(),
    /** 已装载的出站扩展（诊断） */
    list: () => listOutboundExtensions(),
    /** 手动跑一次链（高级用法：先改后发） */
    run: (text: string, opts?: RunOutboundOptions) => runOutboundChain(text, opts),
  };
}
