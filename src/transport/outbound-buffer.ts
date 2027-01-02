/**
 * OutboundBuffer — 出站文本缓冲
 *
 * 收集流式 chunk，流式优先投递（StreamingWriter），降级为静态发送。
 * 独立文件便于单测。
 */
import type { SessionRecord } from '../session/index.js';
import { isExactMediaMarker, splitMediaMarkers } from './rich-media.js';
import type { Logger, ReplyTarget } from '../types.js';
import { chunkMarkdownText } from './chunker.js';
import { isUncertainNetworkError, type OutboundCtx, type OutboundDecorations, type OutboundSessionModel } from '../features/ext-outbound.js';
import { StreamingWriter } from './streaming-writer.js';
import {
  containsRecall,
  containsMedia,
  collectRecallIndices,
  extractRefTag,
  parseOutbound,
  stripDirectives,
  resolveSource,
} from './rich-media.js';
import { stickerPerTurnCtx } from '../features/sticker-gate.js';
import { rememberBotReply } from '../features/bot-reply-memo.js';

/** 流式输出节流间隔(ms)：连续 chunk 累积后停顿该间隔才推送 */
const STREAM_THROTTLE_MS = 200;

/** QQ 流式会话（openStream 返回） */
export interface StreamSessionLike {
  update(content: string): Promise<unknown>;
  complete(): Promise<unknown>;
  /** 可选：读取底层 SDK 截至当前已确认送达平台的全文快照（用于 complete 失败时对账，避免重复补发） */
  getConfirmedText?(): string | undefined;
}

/** 卡片原地更新选项（支持编辑的平台如飞书原地刷卡，不支持的平台如 QQ 按 fallback 自动降级） */
export interface UpdateMarkdownCardOptions {
  /** 编辑不可用、未命中句柄或明确失败时是否自动降级发新卡（默认 `'none'`；翻页类建议 `'send'`） */
  fallback?: 'send' | 'none';
  /** 可选业务卡片 ID（用于扩展/控制器按 cardId 追踪，降级发新卡时自动把别名迁到新卡句柄） */
  cardId?: string;
  /** 可选取消信号 */
  signal?: AbortSignal;
}

/** 卡片原地更新结构化结果 */
export interface UpdateMarkdownCardResult {
  updated: boolean;
  mode: 'in-place' | 'fallback-send' | 'unsupported' | 'not-found' | 'failed' | 'uncertain';
  cardHandle?: string;
  messageId?: string;
  error?: string;
}

/** 从 `sendMarkdownWithKeyboard` 返回值提取可用于原地更新的卡片引用（优先 `cardHandle`，其次 `messageId` / `id`） */
export function extractCardRefFromSendResult(res: unknown): string | undefined {
  if (!res || typeof res !== 'object') return undefined;
  const r = res as {
    cardHandle?: unknown;
    messageId?: unknown;
    id?: unknown;
    message?: { id?: unknown };
    handle?: { parts?: readonly { id?: unknown }[]; ids?: readonly unknown[]; id?: unknown };
  };
  for (const cand of [
    r.cardHandle,
    r.messageId,
    r.id,
    r.message?.id,
    r.handle?.parts?.[0]?.id,
    r.handle?.ids?.[0],
    r.handle?.id,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return undefined;
}

/** QQ Bot 发送接口 */
export interface QQBotSender {
  sendMarkdown(target: ReplyTarget, content: string): Promise<unknown>;
  /**
   * 纯文本消息（`msg_type=0`）。
   *
   * ★ 2026-11-20 主人实测（本条注释曾是错的，已纠正）：
   *   **LaTeX 只有走 markdown 通道（msg_type=2）才渲染**；
   *   走纯文本（`msg_type=0`）时 `$$\textcolor{#E74C3C}{\text{红}}$$` 会原样显示成源码。
   *
   *   ⇒ 正文含成对 `$…$` 时**不许**被降级到这条；
   *     出站降级判定见 `gateway/bootstrap.ts` 的 `hasMarkdownSyntax`（内含 `hasLatexPair`）。
   *
   * 可选：老宿主/SDK 未必暴露，没有就继续用 markdown。
   */
  sendText?(target: ReplyTarget, content: string): Promise<unknown>;
  /** 发送带内联按钮(keyboard)的 markdown 消息 —— 审批卡片/提问卡片用 */
  sendMarkdownWithKeyboard(
    target: ReplyTarget,
    content: string,
    keyboard: unknown,
  ): Promise<unknown>;
  /**
   * 原地更新已发送的交互卡片（仅支持 `cardUpdate` 的平台实现，如飞书 Card 2.0 / 未来 TG·Discord）。
   * - `cardRef` 可传发卡返回的 `cardHandle`、平台 `messageId` 或已绑定的业务 `cardId`；
   * - `keyboard` 省略或传 `undefined`/`null` 时更新为无按钮终态 Markdown 卡片（用于结算定格防误点）。
   */
  updateMarkdownCard?(
    cardRef: string,
    target: ReplyTarget,
    content: string,
    keyboard?: unknown,
    opts?: UpdateMarkdownCardOptions,
  ): Promise<UpdateMarkdownCardResult>;
  /** 将扩展/业务侧自定义 `cardId` 别名绑定到已托管的卡片句柄（按会话作用域隔离） */
  bindCardAlias?(alias: string, cardRef: string, target?: ReplyTarget): boolean;
  /** 快速探测目标渠道当前是否支持卡片原地更新 */
  supportsCardUpdate?(target?: ReplyTarget): boolean;
  /**
   * ★ 2026-12-19：发送带出站扩展装饰（`keyboard` / `suggest_prompt`）的消息。
   * 可选：未实现的旧 mock / 自定义 sender 自动回落 `sendMarkdownWithKeyboard` 或 `sendMarkdown`。
   */
  sendDecorated?(
    target: ReplyTarget,
    content: string,
    decorations: OutboundDecorations,
    signal?: AbortSignal,
  ): Promise<unknown>;
  /**
   * 发**图文卡片**（官方 20261021 新增 msg_type=8）。
   * `card` 形如 `{ type:'tuwen', content:{ title, description, url, pic_url } }`
   * （官方四个字段都必填：title 1-50 / description 1-200 / url、pic_url 必 https ≤1024）。
   */
  sendTuwenCard?(target: ReplyTarget, card: {
    type: 'tuwen';
    content: { title: string; description: string; url: string; pic_url: string };
  }): Promise<unknown>;
  openStream(target: ReplyTarget): StreamSessionLike;
  /** 发送富媒体(图片/语音/视频/文件)；url/localPath 二选一；file 可选指定 fileName；返回新消息 id(若可得) */
  sendMedia(
    target: ReplyTarget,
    kind: 'image' | 'video' | 'voice' | 'file',
    source: { url?: string; localPath?: string; fileName?: string },
  ): Promise<{ id?: string }>;
  /** 撤本 bot 最近发给该 peer 的消息；成功返回 true */
  recallLast(target: ReplyTarget): Promise<boolean>;
  /** 撤本 bot 发给该 peer 的最近第 index 条(index=1 最近一条, 2 倒数第二条...)；成功返回 true */
  recallByIndex(target: ReplyTarget, index: number): Promise<boolean>;
  /** c2c 主动召回消息(官方 is_wakeup:true, 30天窗; 群聊目标应走 sendMarkdown)。2026-09-10 修跨会话 c2c 发送 */
  sendC2cWakeup(target: ReplyTarget, content: string): Promise<unknown>;
}

/** 同一发送器按目标串行发送 */
const outboundSends = new WeakMap<QQBotSender, Map<string, Promise<void>>>();

/**
 * 富媒体感知发送一段完整文本：
 *  1) 若整段为 [RECALL] 指令(去掉指令后无实质内容) → 触发 bot.recallLast
 *  2) 否则解析 [MEDIA:kind|src]，媒体段逐个 bot.sendMedia，文本段照常分块 sendMarkdown
 *  富媒体指令与 [RECALL] 从展示文本中剔除；任一失败不抛(逐项记录由调用方/logger)。
 *
 * resolveTarget(可选): 每次实际发送(每条媒体/每个文本分块)前调用一次, 返回该条的目标。
 * 用于「适配主动」出站: 同一条入站消息的连续回复数到限后自动切主动(去掉 msg_id)。
 * 注意: [RECALL] 撤回动作不消耗计数, 固定用传入 target。
 */
/**
 * 出站扩展的 hook 参数。
 *
 * ★ 2026-11-29：从 `sendRichOutbound` 的内联匿名类型抽出来（子代理复审 🟡-7）。
 *   原来 `outbound.ts` 的 `outboundHookFor()` 返回 `Record<string, unknown>`，
 *   对目标结构**零编译期约束** —— 把 `turnId` 拼成 `turnid`、或者用 `sessionId` 顶替
 *   都能编译通过，运行期扩展拿到空串，正好重演本 PR 要修的那类 bug。
 *
 * ⚠️ **故意不包含 `dataRoot`**：它的权威来源是"桶"（`runOutboundChain` 会合并
 *   `bucket.cfg.dataRoot`），而调用方传的 `opts` 在合并里**排在最后**、会覆盖桶值。
 *   谁要是往这里塞 `dataRoot`，就会把桶给的值盖掉 ⇒ 扩展的配置/`ctx.store` 落到
 *   与"装载位置"不一致的目录。**这里不含它，正是为了让那种写法编译报错。**
 */
export interface OutboundExtHook {
  enabled?: boolean;
  /**
   * ★ 2026-12-01：按**扩展名**跳过（`enabled:false` 是整条链关掉，粒度太粗）。
   *
   * 用途：turnEnd 提交时要防死循环（制造重发的那个扩展不能再看见自己），
   * 但**不能**因此把 `phase='send'` 那批扩展（TTS 摘标记、情绪按钮发卡）也一起关掉。
   * 详见 `RunOutboundOptions.skipExtensions`。
   */
  skipExtensions?: readonly string[];
  /**
   * ★ 2026-12-01：本次是"回合末改写结果的代发"。
   * 收集型扩展（缓存 + annihilate）见到它必须 eturn next() 主动退让，
   * 见 `OutboundCtx.reattach` 与 `docs/extension-contract.md`。
   */
  reattach?: boolean;
  /** 本回合 id（同一回合的所有正文块共享） */
  turnId?: string;
  /** 本回合内第几个正文块（从 0 起）。⚠️ 按 msgId 分组计数，群友插话会重置，见 outbound.ts 注释 */
  chunkIndex?: number;
  /** 是否本回合最后一个正文块（默认 **false**；回合真正结束用 `phase === 'turnEnd'` 判断更准） */
  isLastChunk?: boolean;
  /** 这条出站是什么（默认 text） */
  kind?: 'text' | 'markdown' | 'media' | 'card' | 'forward' | 'other';
  /** 产生本条消息的宿主事件（默认 unknown） */
  source?: OutboundCtx['source'];
  /** 当前出站模式（passive 下"回合末汇总"类扩展应退让） */
  outboundMode?: string;
  /** 主人 openid 白名单 */
  owners?: string[];
  /** ★ 2026-12-19：当前会话实际生效的模型只读快照 */
  sessionModel?: OutboundSessionModel;
  /** 插件自己的 cordis Context（扩展的 kernel） */
  kernel?: unknown;
  /** 带 token 的官方 API 调用 */
  apiCall?: unknown;
  /** 插件 logger */
  logger?: Logger;
  // ★ 2026-11-24（子代理审查 M7）：出站扩展的这三个能力以前靠「多塞几个键」侥幸透传，
  //   类型层没声明 —— 任何一次"显式挑字段"的重构都会让它们静默失效，且编译期零提示。
  appendWake?: (text: string) => unknown;
  appendInterject?: (text: string, opts?: { asOwner?: boolean; ownerOpenid?: string }) => unknown;
  appendSilent?: (text: string) => unknown;
  /** 发送实例的表情包目录（按实例隔离每轮上限 perTurnMax 与库图判定，防止多账号回退到进程首个闸门） */
  stickerDataDir?: string;
  /** 可选发送截止时间戳（epoch ms）：若在目标串行队列排队结束后已过期，直接跳过本次发送（用于重启中断短超时提示） */
  deadlineAtMs?: number;
}

export async function sendRichOutbound(
  bot: QQBotSender,
  target: ReplyTarget,
  text: string,
  limit: number,
  cwd: string | undefined,
  logError?: (msg: string) => void,
  resolveTarget?: () => ReplyTarget,
  /** 逐文本块目标(2026-09-10 主人定 passive 收尾): 传 (块序号i, 总块数total)=>ReplyTarget,
   *  用于「正文块>5 时第 6 块起转主动发送」; undefined=所有块用 resolveTarget/固定 target */
  chunkTarget?: (i: number, total: number) => ReplyTarget,
  /** 每成功发出一个正文块后回调(2026-09-10 主人定 passive 收尾 A 方案): outbound.ts 用它统计
   *  「**同一个 msg_id 下**已发出几个正文块」, 回合结束时决定是否把最后一块复制一份主动补发。
   *  带上 target 是因为 QQ 的被动回复 5 条上限**按 msg_id 计** —— msg_id 一变(群友中途发言)
   *  配额即重置, 计数必须跟着归零, 否则会误补发(2026-09-10 主人指出)。 */
  onBlockSent?: (text: string, target: ReplyTarget) => void,
  /** 引用短号查表(2026-09-13 主人定): 传短号(如 0913a) → 完整 msg_id; 台账见 transport/msg-index.ts */
  refLookup?: (index: string) => string | undefined,
  /**
   * ★ 2026-11-07 主人要的：**正文被平台判违规时告知 AI**。
   *   每块发送失败都会回调 (`err`, `该块文本`)，由上层判断是不是"内容违规"并注入提示；
   *   这里只是把异常**吞掉继续发后续块**（原来一抛就整段中断，后面的正文也全丢了）。
   */
  onSendError?: (err: unknown, text: string) => void,
  /**
   * ★★ 2026-10-16 主人定：**出站扩展链**的上下文（第六套扩展点 `.qqbot-extensions/outbound/`）★★
   *
   * 挂在这里的原因：`sendRichOutbound` 是**所有出站**（AI 正文 / 媒体段 / 卡片文本）的必经之路，
   * 出站扩展才有机会"改正文、消灭这条、额外补发媒体"。
   *
   * 缺省（不传）也**照跑链** —— 扩展可能只想按文本/会话判断；`enabled:false` 才是显式关闭
   * （给内部回环调用用，避免"自己发的又被自己拦"）。
   */
extHook?: OutboundExtHook,
): Promise<void> {
  let peers = outboundSends.get(bot);
  if (!peers) {
    peers = new Map();
    outboundSends.set(bot, peers);
  }
  const key = `${target.scope}:${target.targetId}`;
  const previous = peers.get(key);
  let release!: () => void;
  const queued = new Promise<void>((resolve) => { release = resolve; });
  peers.set(key, queued);
  await previous;
  try {
    // 队列等待结束后校验截止时间：已过期的短超时提示（如重启中断通知）直接放弃，不阻塞后续回复也不迟发过期提示
    if (extHook?.deadlineAtMs !== undefined && Date.now() > extHook.deadlineAtMs) return;
    // 连续两批消息之间沿用发送间隔
    if (previous) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (extHook?.deadlineAtMs !== undefined && Date.now() > extHook.deadlineAtMs) return;
    }
    await sendRichOutboundNow(
      bot, target, text, limit, cwd, logError, resolveTarget, chunkTarget, onBlockSent, refLookup, onSendError, extHook,
    );
  } finally {
    release();
    if (peers.get(key) === queued) peers.delete(key);
  }
}

async function sendRichOutboundNow(
  bot: QQBotSender,
  target: ReplyTarget,
  text: string,
  limit: number,
  cwd: string | undefined,
  logError?: (msg: string) => void,
  resolveTarget?: () => ReplyTarget,
  chunkTarget?: (i: number, total: number) => ReplyTarget,
  onBlockSent?: (text: string, target: ReplyTarget) => void,
  refLookup?: (index: string) => string | undefined,
  onSendError?: (err: unknown, text: string) => void,
  extHook?: Parameters<typeof sendRichOutbound>[11],
): Promise<void> {
  let outboundTexts: string[] | undefined;
  let outboundDecorations: OutboundDecorations | undefined;
  // ★★ 出站扩展链（2026-10-16）：先让扩展改 / 杀这条出站 / 挂装饰，再走原有发送逻辑 ★★
  //   · 动态 import：没装扩展时零开销，也避免 transport ↔ features 的循环依赖；
  //   · **绝不阻断出站**：链里任何异常都吞掉、按原文发（宁可不改，也不能把消息弄丢）。
  //   · ★ 2026-12-19：硬超时兜底配合 AbortController 透传 ctx.signal + ctx.deadlineMs，
  //     超时立即 abort，避免扩展超时后继续发第二条消息。
  if (extHook?.enabled !== false) {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const { runOutboundChain } = await import('../features/ext-outbound.js');
      // ★ 2026-10-26 修（外部作者 wuwo1979 用真机日志实测上报）：
      //   3 秒对**语音合成 / 拆条 / 表情包搜索**都太紧 —— TTS 走网络 1~3 秒，冷启动更容易压线。
      //   超时的后果是"放弃改写/配图、按原文发出"，用户看到的就是"她说要发语音，结果什么都没来"。
      //   改成可配：环境变量 QQBOT_EXT_HOOK_TIMEOUT_MS，默认 8000ms，夹在 [500, 30000]。
      //   （出站链里语音合成已经挪进 ctx.background() 不占这个预算，所以 8 秒是富余而不是更慢。）
      const EXT_HOOK_TIMEOUT_MS = (() => {
        const raw = Number(process.env.QQBOT_EXT_HOOK_TIMEOUT_MS);
        if (Number.isFinite(raw) && raw >= 500) return Math.min(30000, Math.round(raw));
        return 8000;
      })();
      const extAbort = new AbortController();
      const extDeadlineMs = Date.now() + EXT_HOOK_TIMEOUT_MS;
      const chain = runOutboundChain(text, {
        ...(extHook ?? {}),
        target,
        sender: bot,
        signal: extAbort.signal,
        deadlineMs: extDeadlineMs,
        // ★★ 2026-11-29（子代理复审 🔴）：**不能写 `logger: extHook?.logger ?? undefined`**。
      //   那会留下一个**值为 undefined 的 logger 键**，而 runOutboundChain 的合并是
      //   `{ ...(bucket.cfg.logger ? { logger } : {}), ...opts }` —— opts 排在最后，
      //   这个 undefined 键会把桶里的 logger **覆盖成 undefined** ⇒ `merged.logger ?? noop`
      //   ⇒ 扩展在 send 阶段拿到的 `ctx.logger` 是空实现，**所有 ctx.logger.warn / ctx.note 全部静默**。
      //   （只有 turnEnd 那条路是好的，因为它显式传了 logger。）
    ...(extHook?.logger ? { logger: extHook.logger as never } : {}),
      });
      // 防止超时退出 Promise.race 后后台 chain 异常触发 UnhandledPromiseRejection
      void chain.catch(() => undefined);
      const r = await Promise.race([
        chain,
        new Promise<Awaited<ReturnType<typeof runOutboundChain>>>((resolve) => {
          timeoutHandle = setTimeout(() => {
            try { extAbort.abort(new Error('ext-hook-timeout')); } catch { /* ignore */ }
            resolve({ text, killed: false, reason: 'ext-hook-timeout', ran: 0 });
          }, EXT_HOOK_TIMEOUT_MS);
          if (typeof (timeoutHandle as { unref?: () => void }).unref === 'function') {
            (timeoutHandle as { unref: () => void }).unref();
          }
        }),
      ]);
      if (r.reason === 'ext-hook-timeout') {
        logError?.(`im-qqbot: 出站扩展链超时(${EXT_HOOK_TIMEOUT_MS}ms)，已放弃改写/配图、按原文发出`);
      }
      if (r.killed) {
        logError?.(`im-qqbot: 出站被扩展消灭（${r.reason || '未说明原因'}），本条未发送`);
        // 2026-11-11：告诉扩展"这条被谁杀掉了"（它们以前完全看不到这个结果）
        void (async () => {
          try {
            const m = await import('../features/ext-outbound.js');
            await m.notifyOutboundSent({ ok: false, text, target, error: r.reason || 'killed', failedBlocks: 0, killed: true, skipped: extHook?.skipExtensions }, bot, extHook?.skipExtensions);
          } catch { /* ignore */ }
        })();
        return;
      }
      if (r.reason !== 'ext-hook-timeout' && r.decorations) {
        outboundDecorations = r.decorations;
      }
      if (r.messages) {
        outboundTexts = r.messages.map((message) => message.text);
        text = outboundTexts.join('\n');
      } else if (typeof r.text === 'string' && r.text !== text) text = r.text;
    } catch (err) {
      logError?.(`im-qqbot: 出站扩展链异常（已按原文发出）: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }
  // 用原始 text 解析(保留 [MEDIA])：媒体段单独发送，文本段各自剔除残留 [RECALL]
  // 2026-11-11：出站结果统计 —— 给扩展的 `onSent` 回执（以前扩展看不到 transport 的最终结果）
  const sentStat = { total: 0, ok: 0, failed: 0, lastError: '' as string };
  const messages = (outboundTexts ?? [text]).map((part) => ({
    text: part,
    segments: parseOutbound(part).map((segment) => {
      if (segment.type === 'media') return segment;
      const chunks = chunkMarkdownText(stripDirectives(segment.text), limit).filter((chunk) => chunk.trim());
      return { type: 'text' as const, chunks };
    }),
  }));
  const totalTextBlocks = messages.flatMap((message) => message.segments)
    .reduce((total, segment) => total + (segment.type === 'text' ? segment.chunks.length : 0), 0);
  let textIndex = 0;
  // P1 表情包闸门: perTurn(每轮最多 N 张)。每轮=一次 sendRichOutbound(一轮 assistant 回复文本)。
  // 非表情包图(URL/库外文件/音视频)不计；真实闸门(禁群/频率/预算/去重/活性)在 sender.sendMedia 单点。
  const perTurn = stickerPerTurnCtx(cwd, extHook?.stickerDataDir);
  let turnStickerSent = 0;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const { segments } = message;
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, 500));
    // 引用消息(2026-09-13 主人定): 正文里的 [rf:短号] → 查本地台账还原完整 msg_id → 以"引用"形式发出
    const ref = extractRefTag(message.text);
    const refId = (() => {
      const idx = ref?.index;
      if (!idx) return '';
      if (refLookup) {
        try { const hit = refLookup(idx); if (hit) return hit; } catch { /* 查表失败按无引用处理 */ }
      }
      // 兜底: AI 若直接写了完整 msg_id(ROBOT1.0_…)也接受
      if (/^ROBOT1\.0_/i.test(idx)) return idx;
      logError?.(`im-qqbot: 引用短号 ${idx} 在台账里查不到, 本条按普通消息发出`);
      return '';
    })();
    // 叠加引用(2026-09-13 修): 保留 msgId(被动回复) + 加 referenceMessageId —— SDK send() 支持
    // body.msg_id 与 body.message_reference 并存。**所有**目标构造路径都要过这里。
    const withRef = (t: ReplyTarget): ReplyTarget =>
      refId
        ? {
            scope: t.scope,
            targetId: t.targetId,
            msgId: t.msgId,
            referenceMessageId: refId,
            ...(t.platformRef ? { platformRef: t.platformRef } : {}),
          }
        : t;
    const eff = (): ReplyTarget => withRef(resolveTarget ? resolveTarget() : target);
    const hasRecall = containsRecall(message.text);
    // ★ CodeRabbit #83：`[RECALL]` 与媒体同时出现、又没有可撤回消息时，原来只看"剥离后还有没有文本"
    //   ⇒ 纯媒体消息被判成空、媒体被丢掉。这里把媒体段也算进来。
    const hasContent = outboundTexts === undefined
      ? (stripDirectives(message.text).length > 0 || containsMedia(message.text))
      : segments.some((segment) => segment.type === 'media' || segment.chunks.length > 0);
    // 撤回按消息顺序执行；纯撤回未命中不影响后续消息
    if (hasRecall) {
      const indices = collectRecallIndices(message.text);
      let any = false;
      for (const idx of indices) {
        if (await bot.recallByIndex(target, idx)) any = true;
      }
      if (!any && !hasContent) {
        logError?.('im-qqbot: [RECALL] 无可撤回消息或已超时');
        if (outboundTexts === undefined) return;
        continue;
      }
    } else if (!hasContent) {
      if (outboundTexts === undefined) return;
      continue;
    }
    for (const seg of segments) {
      if (seg.type === 'media') {
        const isStickerSeg = perTurn.isSticker(seg.kind, seg.source);
        if (isStickerSeg && perTurn.perTurnMax > 0 && turnStickerSent >= perTurn.perTurnMax) {
          // 本轮已达每轮上限：吞掉后续表情包图(不打扰正文/不回执, 防 LLM 换图重试刷闸)
          logError?.(`im-qqbot: 表情包闸门: 本轮已达每轮上限 ${perTurn.perTurnMax} 张, 已忽略后续表情包`);
          continue;
        }
        const src = resolveSource(seg.source, cwd);
        const sourceOpt = src.kind === 'url' ? { url: src.url } : { localPath: src.path };
        sentStat.total += 1;
        try {
          await bot.sendMedia(eff(), seg.kind, sourceOpt);
          sentStat.ok += 1;
          if (isStickerSeg) turnStickerSent += 1;
        } catch (err) {
          if (err instanceof Error && err.name === 'StickerGateDenied') {
            logError?.(`im-qqbot: 表情包闸门拦截: ${err.message}`);
          } else {
            sentStat.failed += 1;
            sentStat.lastError = err instanceof Error ? err.message : String(err);
            logError?.(`im-qqbot: 富媒体发送失败(${seg.kind}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } else {
        const chunks = seg.chunks;
        sentStat.total += chunks.length;
        for (let ci = 0; ci < chunks.length; ci++) {
          const chunk = chunks[ci]!;
          // 变换结果按整批计算块序号；未变换的消息沿用原有分段计数
          const tgt = chunkTarget
            ? withRef(chunkTarget(outboundTexts === undefined ? ci : textIndex, outboundTexts === undefined ? chunks.length : totalTextBlocks))
            : eff();
          textIndex += 1;
          // 记住她刚说的话(2026-09-13): 相关度信号 relReply 要用「当前消息 vs 她上一条发言」判断
          // "是不是有人在接她的话" —— 内存级, 不落盘, 失败也不影响发送
          try { if (tgt.scope === 'group') rememberBotReply(tgt.targetId, chunk); } catch { /* ignore */ }
          try {
            const isFinalTextChunk = textIndex === totalTextBlocks;
            const effDec: OutboundDecorations | undefined = isFinalTextChunk && outboundDecorations
              ? {
                  ...(outboundDecorations.keyboard !== undefined ? { keyboard: outboundDecorations.keyboard } : {}),
                  ...(tgt.scope === 'c2c' && Array.isArray(outboundDecorations.suggestPrompt) && outboundDecorations.suggestPrompt.length > 0
                    ? { suggestPrompt: outboundDecorations.suggestPrompt }
                    : {}),
                }
              : undefined;
            const hasEffDec = !!(effDec && (effDec.keyboard !== undefined || (effDec.suggestPrompt && effDec.suggestPrompt.length > 0)));
            if (hasEffDec && typeof bot.sendDecorated === 'function') {
              await bot.sendDecorated(tgt, chunk, effDec!);
            } else if (hasEffDec && effDec!.keyboard !== undefined && typeof bot.sendMarkdownWithKeyboard === 'function') {
              try {
                await bot.sendMarkdownWithKeyboard(tgt, chunk, effDec!.keyboard);
              } catch (kbErr) {
                if (isUncertainNetworkError(kbErr)) throw kbErr;
                await bot.sendMarkdown(tgt, chunk);
              }
            } else {
              await bot.sendMarkdown(tgt, chunk);
            }
            sentStat.ok += 1;
            onBlockSent?.(chunk, tgt);
          } catch (err) {
            sentStat.failed += 1;
            sentStat.lastError = err instanceof Error ? err.message : String(err);
            // 单块失败不中断整段：把错误交给上层（可能是"内容违规"），继续发后面的块
            onSendError?.(err, chunk);
            logError?.(`im-qqbot: 正文块发送失败: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (ci < chunks.length - 1) {
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      }
    }
  }
  // 2026-11-11：**发完之后**把结果回执给出站扩展的 `onSent`
  //   （fire-and-forget：扩展报错/超时绝不影响已经发出去的消息）
  void (async () => {
    try {
      const m = await import('../features/ext-outbound.js');
      await m.notifyOutboundSent({
        ok: sentStat.failed === 0 && sentStat.ok > 0,
        text,
        target,
        ...(sentStat.lastError ? { error: sentStat.lastError } : {}),
        failedBlocks: sentStat.failed,
        killed: false,
        skipped: extHook?.skipExtensions,
      }, bot, extHook?.skipExtensions);
    } catch { /* ignore */ }
  })();
}

/** 待发送缓冲超过这个长度就告警一次（不丢内容） */
const OUTBOUND_BUFFER_WARN_BYTES = 200_000;

/** ★ 4.1：媒体标记前缀长度（`[MEDIA:` 与 `<MEDIA:` 都是 7 字符） */
const MEDIA_PREFIX_LEN = 7;

/**
 * ★★ 4.1（第十六版修正）：**一次遍历**找出最早出现的媒体前缀（`[media:` / `<media:`）。
 *
 * 原来用两次 `indexOfIgnoreCase`（各找一种），而这条路径每提取一条标记就重进一次，
 *   于是 1000 条标记会产生约 **1950 万次**起点检查（全在同步 `append()` 里）。
 *   现在单次遍历同时认两种前缀 ⇒ O(N)。
 *
 * ★ 仍然逐位比较：`toLowerCase()` 可能改变长度（`İ` → 2 个码元），
 *   不能拿小写副本的下标去切原串（那是第五版踩过的坑）。
 */
function findFirstMediaPrefix(s: string): { idx: number; isAngle: boolean } | null {
  const max = s.length - MEDIA_PREFIX_LEN;
  for (let i = 0; i <= max; i += 1) {
    const c = s[i];
    if (c !== '[' && c !== '<') continue;
    let ok = true;
    // 第 0 字符已由上面判过，从第 1 位起比较 `media:`
    for (let k = 1; k < MEDIA_PREFIX_LEN; k += 1) {
      const ch = s[i + k];
      if (ch === undefined || ch.toLowerCase() !== '[media:'[k]) { ok = false; break; }
    }
    if (ok) return { idx: i, isAngle: c === '<' };
  }
  return null;
}
/**
 * 在原串上做忽略大小写的子串查找（返回原串下标，找不到 -1）。
 *
 * ★ 必须逐位比较：`toLowerCase()` 不保证长度不变（`İ` → 2 个 UTF-16 码元），
 *   拿小写副本的下标去切原串会切错位（第五版踩过的坑）。
 */
function indexOfIgnoreCase(haystack: string, needleLower: string): number {
  const n = needleLower.length;
  const max = haystack.length - n;
  for (let i = 0; i <= max; i += 1) {
    let ok = true;
    for (let k = 0; k < n; k += 1) {
      const c = haystack[i + k];
      if (c === undefined || c.toLowerCase() !== needleLower[k]) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

export class OutboundBuffer {
  private buffer = '';
  // ── ★★ 4.1（第三版修正）：媒体指令过滤 ─────────────────────────────
  //
  // 为什么必须有：`StreamingWriter.update()` 把增量**原样**发到平台，
  // 而 `[MEDIA:image|xxx]` 这种标记必须由 `sendRichOutbound` 解析后调 `sendMedia()` 才会上传成图。
  // 流式成功后 `flush()` 跳过 `sendRichOutbound` ⇒ **图片交付变成指令文本交付**（用户看到一串标记）。
  //
  // 做法：喂给 writer 前先过一道状态机 —— 媒体段**不进流**，只收进 `mediaSegments`，
  // 流式成功后单独补一次 `sendRichOutbound`（它只负责解析媒体，正文已流出不会重发）。
  /** 可能是 `[MEDIA:` 前缀的尾巴（还没确认是不是媒体标记） */
  private pendingTail = '';
  /** 正在收集 `[MEDIA:...]` */
  private inMedia = false;
  /** `inMedia` 期间累积的内容 */
  private mediaBuf = '';
  /** ★ 4.1（第四版修正）：媒体标记的闭合符（`]` 或 `>`） */
  private mediaClose: ']' | '>' = ']';
  /** 方括号配对深度（`C:\pics\[旅行]\a.png` 不提前截断） */
  private mediaDepth = 0;
  /** 已收集的完整媒体段（流式成功后单独补发） */
  private readonly mediaSegments: string[] = [];
  /** 是否真的向 writer 喂过**非空**内容（纯媒体消息要跳过 finish，走静态路径） */
  private writerFed = false;
  /**
   * ★★ 4.1（第十六版修正）：**流式路径的 [RECALL] 状态** ——
   *   撤回指令原来只在 `sendRichOutbound`（静态）里处理，流式成功后不再走静态
   *   ⇒ `[RECALL]` 会原样显示在聊天里、而且不会撤回。
   *   这里在喂 writer 前把它剥掉并收集序号，`flush()` 里（确认流式成功）统一执行一次。
   */
  private recallPending = '';
  private pendingRecalls: number[] = [];
  /** 缓冲过大只告警一次（见 append 的注释） */
  private warnedBig = false;
  private flushing = false;
  /**
   * ★ 4.1：`StreamingWriter.finish()` **只能调一次**。
   *   finish 之后再来的 chunk 走不了流式（流已终结），必须改走静态发送 ——
   *   原来每次都调 `finish()`，第二次会拿到 `!shouldFallback` 然后**把新 chunk 吞掉**。
   */
  private writerFinished = false;
  /**
   * ★★ 4.1（第二版修正）：已被 `cancel()` 中止。
   *   `flush()` 在 `await this.writer.finish()` 期间可能被 cancel —— 那时 writer 降级标志变真，
   *   会继续走到下面的 `sendRichOutbound(pending)` 把**已取消的正文**发出去。
   */
  private cancelled = false;
  private readonly writer: StreamingWriter | null;

  public constructor(
    private readonly record: SessionRecord,
    private readonly bot: QQBotSender,
    private readonly limit: number,
    private readonly logger: Logger,
    streamingEnabled: boolean,
    private readonly cwd: string | undefined = undefined,
    private readonly resolveTarget?: () => ReplyTarget,
    /** 逐文本块目标(2026-09-10 passive 收尾; 正文块>5 第6块起转主动) */
    private readonly chunkTarget?: (i: number, total: number) => ReplyTarget,
    /** 每成功发出一个正文块后回调(见 sendRichOutbound 同名参数) */
    private readonly onBlockSent?: (text: string, target: ReplyTarget) => void,
    /** 引用短号查表(见 sendRichOutbound 同名参数; 2026-09-13 主人定) */
    private readonly refLookup?: (index: string) => string | undefined,
    /**
     * 出站正文清洗（issue #72）。
     *
     * ⚠️ 2026-11-19 审查抓到的缺口：缓冲区**直接**调 `sendRichOutbound`，
     *    绕过了 `OutboundRouter.send()` 里那道清洗 ⇒ 时间头照样漏出去（实测确认）。
     *    所以这里要再来一次。
     *
     * 局限：**流式（StreamingWriter）那条路修不了** —— 它是增量 update，
     * 分块到达时时间头可能被切成两半，逐块清洗会把正文切坏。
     * 好在流式只在 c2c + 有 msgId 时开，群里走的是下面这条静态路径。
     */
    private readonly stripFn?: (text: string) => string,
    /**
     * ★ 2026-11-24（CodeRabbit #87）：回退路径也要带出站扩展的 caps
     *   （appendWake / appendSilent / apiCall）—— 否则流式降级后扩展 `annihilate()` 掉正文，
     *   依然没法通知模型，跟 send() 路径行为不一致。
     */
    private readonly extCaps?: Parameters<typeof sendRichOutbound>[11],
    /**
     * ★ 4.1（第三版修正）：内容违规通知回调。
     *
     * 为什么必须有：v2 入口开流失败后会走到 `flush()` 的**静态降级**分支，
     * 而 `sendRichOutbound()` 会吞掉发送异常并调可选的 `onSendError`。
     * 原来这里传 `undefined` ⇒ agent 收不到通知，也没有既有的改写重发机会。
     * 同一条 v2 消息在改动前走 `OutboundRouter.send()` 时是传 `onSendErrorFor(record)` 的。
     *
     * 放参数末尾 = 不破坏现有单测的调用顺序。
     */
    private readonly onSendError?: (err: unknown) => void,
  ) {
    this.writer = streamingEnabled
      ? new StreamingWriter({
          bot,
          target: record.replyTarget,
          // ★ 2026-11-06：把"逐条现算目标"也交给流式通道，
          //   否则它会一直拿 record.replyTarget 里那个可能早已过期的 msg_id 去被动回复。
          ...(resolveTarget ? { resolveTarget } : {}),
          logger,
          throttleMs: STREAM_THROTTLE_MS,
        })
      : null;
  }

  /**
   * 追加文本增量。
   *
   * 2026-11-12 性能观察：`flush()` 是串行的（`flushing` 锁），发送慢时这段时间新到的
   * 增量会全部堆在 `buffer` 里。正常情况只有几 KB，但极端情况（QQ 端卡住 + AI 狂输出）
   * 可能涨到几 MB，再一次性 `chunkMarkdownText` 会有明显 GC 停顿。
   * 这里**只加可见性、不丢内容**：超过阈值打一条 warn（便于事后从日志确认"是不是堆积了"）。
   * 真正的背压应该在 AI 侧（流式输出本身就受限于上一个 flush），不在传输层做丢弃。
   */
  public append(text: string): void {
    this.buffer += text;
    // ★ 4.1：writer 已 finish / 已 abort 之后不能再 append（流已终结），
    //   只累到静态 buffer，由下一轮 flush 静态发出。
    // ★★ 4.1（第三版修正）：喂 writer 前先过**媒体过滤**（见字段注释）
    if (this.writer && !this.writerFinished) this.feedWriterFiltered(text);
    if (this.buffer.length > OUTBOUND_BUFFER_WARN_BYTES && !this.warnedBig) {
      this.warnedBig = true;
      try {
        this.logger.warn?.(`[outbound] 待发送缓冲已到 ${this.buffer.length} 字（flush 跟不上 or 发送变慢），不丢内容，仅告警一次`);
      } catch { /* ignore */ }
    }
  }

  /**
   * ★★ 4.1（第四版修正）：把增量喂给 writer，但**跳过媒体指令**。
   *
   * 支持两种写法（与 `rich-media.ts` 的静态解析器同口径）：
   *   · `[MEDIA:kind|src]` —— 闭合符 `]`，路径里的方括号**按配对计数**（`C:\pics\[旅行]\a.png` 不提前截断）
   *   · `<MEDIA:kind|src>` —— 闭合符 `>`（`normalizeMediaMarkers` 会把它转成方括号版）
   *
   * 三态处理：
   *   · `normal`：正常喂；末尾若是前缀的**一部分**（`[`、`[M`…`[MEDIA`），暂存到 `pendingTail` 等下一个 delta；
   *   · `inMedia`：收集到闭合为止；闭合后用 `isExactMediaMarker()` **二次校验** ——
   *     真能解析成媒体的收进 `mediaSegments`，否则（无真实路径的格式说明）当普通文本流出去；
   *   · 遇到换行 / 超过 2048 字仍未闭合 → 立刻中止，把 `mediaBuf` 当普通文本喂出去
   *     （防止未闭合的说明文字吞掉下一行真正的媒体指令）。
   */
  /**
   * ★★ 4.1（第十七版修正）：**统一出口**：先剥 `[RECALL]`、再喂 writer。
   *
   * 为什么要挪到这里：上一版在 `feedWriterFiltered` **入口**就剥，
   *   于是它跑在媒体状态机**之前**，带来两个错：
   *     ① `[MEDIA:image|/tmp/[RECALL]/a.png]` 这种**路径里含** `[RECALL]` 的合法标记被误剥；
   *     ② `说明 [MEDIA:image|/tmp/[RE` 在 flush 时 `recallPending` 被吐在 `mediaBuf` 前面，
   *        正文变成逆序 `说明 [RE[MEDIA:image|/tmp/`。
   *   现在只有"确认要输出普通正文"时才走这里，媒体路径不经过它。
   */
  private emitText(chunk: string): void {
    if (!chunk) return;
    const recalled = this.stripRecall(chunk);
    if (!recalled) return;
    this.writer?.append(recalled);
    this.writerFed = true;
  }

  /**
   * ★ 4.1（第十七版修正）：把暂存的 `[RECALL` 残段**立刻**当普通正文吐出去。
   *
   * 只在"接下来要进入媒体状态"时调用：`[` / `<` 绝不可能续接 `[RECALL`，
   *   所以这一刻它已经确定不是撤回指令，先吐出去才能保住正文顺序。
   */
  /**
   * ★★ 4.1（第十七版修正）：执行收集到的撤回指令（返回"确实执行过"）。
   *
   * 时序要求：**必须在 `writer.finish()` 之前调用** —— 否则新消息已登记进 `sentByPeer`，
   *   `recallLast()` 会把刚发出的这条自己撤掉。
   *
   * 统一走 `recallByIndex(tgt, n)`（`n=1` 时与 `recallLast` 等价），与静态路径同口径。
   */
  private async runPendingRecalls(): Promise<boolean> {
    if (this.pendingRecalls.length === 0) return false;
    const recalls = this.pendingRecalls;
    this.pendingRecalls = [];
    const tgt = this.record.replyTarget;
    for (const n of recalls) {
      try {
        const ok = await this.bot.recallByIndex(tgt, n);
        if (!ok) this.logger.warn('im-qqbot: [RECALL] 无可撤回消息或已超时');
      } catch (err) {
        this.logger.warn(`im-qqbot: [RECALL] 执行失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return true;
  }

  private flushRecallPending(): void {
    if (!this.recallPending) return;
    const p = this.recallPending;
    this.recallPending = '';
    this.writer?.append(p);
    this.writerFed = true;
  }
  /**
   * ★★ 4.1（第十六版修正）：**流式路径的 `[RECALL]` 过滤器**。
   *
   * 撤回指令的静态处理在 `sendRichOutbound` 里（`collectRecallIndices`），
   *   但流式成功后**不再走静态** ⇒ `[RECALL]` 会原样出现在聊天里、也不撤回。
   *   这里在喂 writer 之前把它剥掉、收集序号，等 `flush()` 确认流式成功后再统一执行一次。
   *
   * 跨 delta 支持：`[RE` + `CALL]` 这种也认（未完成的候选暂存在 `recallPending`）。
   * 纯文本 `[RECALL]` 讲解（例如"用 [RECALL] 可以撤回"）也照样会被当指令执行 ——
   *   这与静态路径的历史行为一致，不在这里另做区分。
   */
  private stripRecall(text: string): string {
    if (!text && !this.recallPending) return text;
    let rest = this.recallPending + text;
    this.recallPending = '';
    let out = '';
    while (rest.length > 0) {
      const at = indexOfIgnoreCase(rest, '[recall');
      if (at < 0) {
        // ★ 跨 delta：末尾可能只是 `[recall` 的**部分前缀**（`[RE` / `[RECA` …），
        //   留回 `recallPending` 等下一段拼，别把半截标记当正文发出去。
        const maxTail = Math.min(6, rest.length);   // `[recall` 全长 7，部分最多 6
        let tail = 0;
        for (let n = maxTail; n > 0; n -= 1) {
          const seg = rest.slice(rest.length - n);
          let match = true;
          for (let k = 0; k < n; k += 1) {
            const c = seg[k];
            if (c === undefined || c.toLowerCase() !== '[recall'[k]) { match = false; break; }
          }
          if (match) { tail = n; break; }
        }
        if (tail > 0) {
          out += rest.slice(0, rest.length - tail);
          this.recallPending = rest.slice(rest.length - tail);
          return out;
        }
        out += rest;
        break;
      }
      out += rest.slice(0, at);
      const tail = rest.slice(at);
      const m = /^\[RECALL(?::\s*(\d+))?\]/i.exec(tail);
      if (m) {
        const n = m[1] ? Number.parseInt(m[1], 10) : 1;
        if (Number.isFinite(n) && n >= 1 && n <= 100) this.pendingRecalls.push(n);
        rest = tail.slice(m[0].length);
        continue;
      }
      // ★★ 4.1（第十七版修正）：**只有"仍可能补全成合法指令"的前缀才暂存** ——
      //   反例（兔子抓到）：`说明 [RECALLING] [RECALL]`。
      //   上一版遇到 `[RECALLING]` 校验失败后直接 `out += tail; return`，
      //   把后面真正的 `[RECALL]` 一起漏进正文流、也不撤回。
      //   现在：确定无效的候选只推进 7 字符（`[RECALL`），继续扫后面的合法指令。
      if (tail.length < 20 && /^\[recall(?::\s*\d*)?$/i.test(tail)) {
        this.recallPending = tail;
        return out;
      }
      out += tail.slice(0, 7);
      rest = tail.slice(7);
      continue;
    }
    return out;
  }
  private feedWriterFiltered(text: string): void {
    // ★ 4.1（第十七版修正）：`[RECALL]` 剥离挪到 `emitText()`（媒体状态机之后），
    //   这里直接处理媒体，避免误伤"路径里含 [RECALL]"的合法标记、也避免正文乱序。
    let rest = this.pendingTail + text;
    this.pendingTail = '';
    const MAX_MEDIA = 2048;
    while (rest.length > 0) {
      if (this.inMedia) {
        // 收集到闭合符（方括号要按配对计数）
        let i = 0;
        let closed = false;
        // ★★ 4.1（第八版修正）：**上限只在"疑似嵌套假候选"时生效** ——
        //   第七版把 `MAX_MEDIA` 当成单次扫描硬上限，结果是**合法的长 URL 标记**也被截断：
        //   `[MEDIA:image|https://x/a.png?` + `q`.repeat(2050) + `]` 会在闭合符前停下、
        //   被当正文发出去 ⇒ 图片不发送（`rich-media.ts` 本身没有长度限制）。
        //
        //   现在按 `mediaDepth` 分情况：
        //     · 深度恒为 1（正常单层标记，URL 再长也是 1）→ **不设上限，扫到闭合为止**；
        //     · 深度 > 1（`[MEDIA:[MEDIA:...` 这种嵌套假候选）→ 到 `MAX_MEDIA` 就放弃。
        //   这样既保住长合法标记，又把 `'[MEDIA:'.repeat(n)` 的平方级压成线性
        //   （每轮至少吐出 `MAX_MEDIA` 个字符，总扫描量 O(N)）。
        // ★ 4.1（第十二版修正）：**下界保底 1** ——
        //   `mediaBuf.length > MAX_MEDIA` 时 `MAX_MEDIA - len + 1` 会算成 0 或负数，
        //   导致 `for (i = 0; i < 0)` 既不消费 rest 也不进放弃分支 ⇒ 整个流卡死。
        const scanCap = Math.max(1, Math.min(rest.length, MAX_MEDIA - this.mediaBuf.length + 1));
        /** ★ 第八版：是否因为"嵌套 + 到上限"被截断（只有这种才该放弃候选） */
        let cappedByNest = false;
        for (; i < rest.length; i += 1) {
          const ch = rest[i];
          // ★ 4.1（第五版修正）：**换行不是非法字符** ——
          //   `rich-media.ts` 的 MEDIA_RE 允许来源里带换行（解析时会 trim 两端空白），
          //   所以 `[MEDIA:image|\nhttps://x/a.png]` 是**合法标记**，不能在这里提前退出。
          //   只有"未闭合"的情况才需要在换行处放弃（下面的 sawNewline 只用于那个分支）。
          if (this.mediaClose === ']') {
            if (ch === '[') this.mediaDepth += 1;
            else if (ch === ']') {
              this.mediaDepth -= 1;
              if (this.mediaDepth === 0) { closed = true; i += 1; break; }
            }
          } else if (ch === '>') { closed = true; i += 1; break; }
          // ★ 只在**嵌套**（深度 > 1）且已到上限时截断；单层长标记继续扫
          // ★★ 4.1（第十一版修正）：**只有"被上限真正截断"时才算嵌套截断** ——
          //   `scanCap` 恒等于 `rest.length`（本 delta 扫完）时，depth > 1 只说明
          //   "内层候选还没闭合"（合法的跨 delta 场景），绝不能当假候选放弃，
          //   否则内层标记的前半段会被当正文吐掉、后续 delta 再也接不上。
          if (i + 1 >= scanCap && scanCap < rest.length && this.mediaDepth > 1) {
            cappedByNest = true;
            break;
          }
        }
        this.mediaBuf += rest.slice(0, i);
        rest = rest.slice(i);
        if (closed) {
          // ★ 二次校验：只有真能解析成媒体才收进 mediaSegments
          if (isExactMediaMarker(this.mediaBuf)) {
            this.mediaSegments.push(this.mediaBuf);
            this.mediaBuf = '';
          } else {
            // ★★ 4.1（第九版修正）：**整段一次扫完，别"吐 7 字符再重扫"** ——
            //
            //   反例：`'<MEDIA:'.repeat(4000) + 'x>'`。尖括号模式的 `mediaDepth` 恒为 0，
            //   所以"嵌套截断"不生效，每个假候选都扫到最远的 `>`、校验失败后只吐 7 字符再重扫
            //   ⇒ 兔子实测 28KB 要 **5600 万次**字符扫描（同步阻塞事件循环）。
            //
            //   现在：用 `splitMediaMarkers()`（与静态路径同一个 `MEDIA_RE`）**一次扫完整段** ——
            //   能解析的收进 `mediaSegments`，其余当文本吐出去，**不再把剩余塞回 rest 重扫** ⇒ 严格 O(N)。
            //   同时仍保留"假候选里识别真标记"的能力（例子见老注释：
            //   `说明：[MEDIA:示例\n图 [MEDIA:image|x.png] 完成`）。
            const split = splitMediaMarkers(this.mediaBuf);
            if (split.markers.length > 0) {
              for (const mk of split.markers) this.mediaSegments.push(mk);
            }
            if (split.rest) this.emitText(split.rest);
            this.mediaBuf = '';
          }
          this.inMedia = false;
          this.mediaDepth = 0;
          continue;
        }
        // ★★ 4.1（第十六版修正）：**不再因为"换行"放弃候选** ——
        //   `rich-media` 的 `MEDIA_RE` 允许来源里带换行（`[MEDIA:image|\nurl]` 是合法的），
        //   而"跨 delta 未闭合"更是正常情况（`图 [MEDIA:image|` + `url] 完成`）。
        //   原来只要见过换行就整段吐 ⇒ 换行处被切断的合法标记永远发不出图片。
        //
        //   现在只有两种情况才放弃：
        //     · `cappedByNest` —— 嵌套假候选被扫描上限截断（防 O(n²)）；
        //     · 超过 64KB 硬上限 —— 防内存无限累积。
        //   其余一律 `return` 等下一个 delta；真正的收尾由 `flush()` 兜底（它会先
        //   `splitMediaMarkers` 提取完整标记、再把剩余当正文吐出去）。
        const HARD_MAX_MEDIA = 65_536;
        const giveUpWhole = cappedByNest || this.mediaBuf.length > HARD_MAX_MEDIA;
        if (giveUpWhole) {
          // 嵌套截断 / 超长：肯定不是合法标记，整段一次扫完当文本吐出
          const splitG = splitMediaMarkers(this.mediaBuf);
          for (const mk of splitG.markers) this.mediaSegments.push(mk);
          if (splitG.rest) this.emitText(splitG.rest);
          this.mediaBuf = '';
          this.inMedia = false;
          this.mediaDepth = 0;
          continue;
        }
        return;
      }
      // normal：一次遍历找出最早出现的媒体前缀（`[media:` / `<media:`）
      //
      // ★★ 4.1（第十六版修正）：**一次查找代替两次全串扫描** ——
      //   原来 `indexOfIgnoreCase(rest, '[media:')` 与 `'<media:'` 各扫一遍，
      //   而这条路径每提取一条标记就会重进一次 ⇒ 1000 条标记约 **1950 万次**起点检查
      //   （全在同步 append 里）。现在单次遍历同时认两种前缀，复杂度回到 O(N)。
      //
      // ★ 仍然逐位比较（不能用 `toLowerCase()` 副本：它可能改变长度，见第五版注释）。
      const pref = findFirstMediaPrefix(rest);
      if (pref) {
        const head = rest.slice(0, pref.idx);
        // ★ 4.1（第十六版修正）：**纯媒体消息的前导空白不该开文本流** ——
        //   `  [MEDIA:image|x.png]` 原来会把两个空格喂进 writer、开出一条只有空白的流；
        //   没有前导空格的同一条消息却走静态。这里要求"已经开流"或"确实有非空白内容"才喂。
        if (head && (this.writerFed || head.trim())) {
          this.emitText(head);
          this.writerFed = true;
        }
        // ★ 4.1（第十七版修正）：进入媒体状态前，先把 `[RECALL` 残段吐出去 ——
        //   `[` / `<` 绝不可能续接 `[RECALL` ⇒ 它已经确定不是撤回指令，先吐才能保住顺序。
        this.flushRecallPending();
        this.inMedia = true;
        const prefixLen = pref.isAngle ? '<MEDIA:'.length : '[MEDIA:'.length;
        // 用**原串**切（pref.idx 与原串坐标一致）
        this.mediaBuf = rest.slice(pref.idx, pref.idx + prefixLen);
        this.mediaClose = pref.isAngle ? '>' : ']';
        this.mediaDepth = pref.isAngle ? 0 : 1;
        rest = rest.slice(pref.idx + prefixLen);
        continue;
      }
      // 没找到完整前缀 → 看末尾是不是它的**部分前缀**（`[` / `[M` … `[MEDIA`，跨 delta 用）
      let tail = 0;
      const maxTail = Math.min(6, rest.length);   // 前缀全长 7，部分前缀最多 6
      for (let n = maxTail; n > 0; n -= 1) {
        const seg = rest.slice(rest.length - n);
        let match = true;
        for (let k = 0; k < n; k += 1) {
          const c = seg[k];
          if (c === undefined || (c.toLowerCase() !== '[media:'[k] && c.toLowerCase() !== '<media:'[k])) { match = false; break; }
        }
        if (match) { tail = n; break; }
      }
      if (tail > 0) {
        const head = rest.slice(0, rest.length - tail);
        if (head && (this.writerFed || head.trim())) {
          this.emitText(head);
          this.writerFed = true;
        }
        this.pendingTail = rest.slice(rest.length - tail);
        return;
      }
      if (rest && (this.writerFed || rest.trim())) {
        this.emitText(rest);
        this.writerFed = true;
      }
      return;
    }
  }

  /** 获取当前累积文本 */
  public get text(): string {
    return this.buffer;
  }

  /**
   * 发送所有累积文本：流式优先，降级静态。
   *
   * ★★ 4.1 重写（评审「坑 1」第 5 点）：原来 `finally { this.buffer = '' }` 会连
   *   **`await` 期间新 append 进来的 chunk 一起清掉**（发送慢时必然丢正文）。
   *   现在改成：
   *     ① 开头**原子取出**当前 buffer（发送期间新来的进新的 buffer）；
   *     ② `writer.finish()` 只调一次（`writerFinished`）；
   *     ③ 发送完**复查** buffer，非空就继续刷下一批。
   */
  public async flush(): Promise<void> {
    if (this.flushing || !this.buffer.trim()) return;
    this.flushing = true;
    try {
      // 上限防"发送期间无限产出"导致的死循环（正常远达不到）
      for (let round = 0; round < 10; round += 1) {
        if (this.cancelled) break;
        const pending = this.buffer;
        this.buffer = '';                 // ★ 先取出：这期间 append 的会进新 buffer
        if (!pending.trim()) break;

        // ★ 4.1（第三版修正）：把暂存的"疑似媒体前缀尾巴"先刷出去（此时已确认不是媒体）
        if (this.pendingTail) {
          if (this.writer && !this.writerFinished) {
            this.writer.append(this.pendingTail);
            this.writerFed = true;
          }
          this.pendingTail = '';
        }


        // ★ 4.1（第四版修正）：**结束文本流前，把未闭合的 mediaBuf 当普通文本刷出去** ——
        //   否则 `说明：[MEDIA: 后面填写类型和路径` 这类文字会被永久丢弃
        //   （它既不是完整媒体，也不会进 mediaSegments）。
        if (this.inMedia && this.mediaBuf) {
          // ★★ 4.1（第十三版修正）：**结束流前也要先把完整标记提取走** ——
          //   反例：`[MEDIA:fake [MEDIA:image|https://x/a.png]`（无换行、未超限，
          //   一直留在 `mediaBuf` 等不到后续 delta），直接当文本喂给 writer 会让图片发不出去。
          const splitF = splitMediaMarkers(this.mediaBuf);
          for (const mk of splitF.markers) this.mediaSegments.push(mk);
          const tailF = splitF.rest;
          // ★ 4.1（第十四版修正）：只有**非空白**残段才喂 writer ——
          //   避免 `"   [MEDIA:image|a.png]"` 这种仅剩空白的残段误开一条空文本流。
          if (tailF && tailF.trim()) {
            if (this.writer && !this.writerFinished) {
              this.writer.append(tailF);
              this.writerFed = true;
            }
          }
          this.mediaBuf = '';
          this.inMedia = false;
          // ★ 4.1（第十四版修正）：把闭合符也一起复位，别把上一轮的状态留给下一次
          this.mediaDepth = 0;
          this.mediaClose = ']';
        }
        // ★★ 4.1（第十七版修正）：**`[RECALL` 残段放在 `mediaBuf` 之后吐** ——
        //   原来放在前面，`说明 [MEDIA:image|/tmp/[RE` 会变成逆序 `说明 [RE[MEDIA:image|/tmp/`。
        if (this.recallPending) {
          if (this.writer && !this.writerFinished) {
            this.writer.append(this.recallPending);
            this.writerFed = true;
          }
          this.recallPending = '';
        }

        let streamed = false;
        // ★ 4.1（第三版修正）：**没喂过任何正文就别 finish** —— 纯媒体消息（只有 `[MEDIA:...]`）
        //   如果此时 finish，writer 会发一条空消息；直接走下面的静态路径把媒体交给 sendRichOutbound。
        let recallsDone = false;
        if (this.writer && !this.writerFinished && this.writerFed) {
          this.writerFinished = true;     // ★ 只 finish 一次
          // ★★ 4.1（第十七版修正）：**撤回必须在 `finish()` 之前执行** ——
          //   一旦 `openStream` 把流式消息登记进 `sentByPeer`，`recallLast()` 就会把
          //   **刚发出的这条新消息**撤掉（静态路径是先撤旧消息、再发并登记新消息）。
          //   这里抢在 `complete()` 之前跑，新消息还没进栈，时序与静态路径一致。
          if (this.pendingRecalls.length > 0) {
            recallsDone = await this.runPendingRecalls();
          }
          await this.writer.finish();
          // ★ 4.1：await 期间被 cancel → 立刻放弃（别再静态发出去）
          if (this.cancelled) break;
          // 流式成功（未降级）→ 这一批已经由 writer 增量发出去了
          if (!this.writer.shouldFallback) streamed = true;
        }
        if (this.cancelled) break;

        // ★ 4.1（第十七版修正）：**流式路径的撤回已在 finish 之前做完**（见上）。
        //   只有"没喂过正文、走纯静态"的情况才需要在这里兜底（`recallsDone` 为 false）。
        if (!recallsDone && this.pendingRecalls.length > 0) {
          recallsDone = await this.runPendingRecalls();
        }

        if (!streamed) {
          // 降级 / writer 已终结：静态发送这一批（富媒体感知）
          // ★ 2026-11-19 issue #72：这条路径**不经** OutboundRouter.send()，必须自己洗一遍。
          const outText = this.stripFn ? this.stripFn(pending) : pending;
          if (outText.trim()) {
            await sendRichOutbound(
              this.bot,
              this.record.replyTarget,
              outText,
              this.limit,
              this.cwd,
              (m) => this.logger.error(m),
              this.resolveTarget,
              this.chunkTarget,
              this.onBlockSent,
              this.refLookup,
              this.onSendError,   // ★ 4.1（第三版修正）：降级路径也要能通知内容违规
              { source: 'assistant/message', ...(this.extCaps ?? {}) }, // ★ CodeRabbit #87：与 send() 路径一致
            );
          }
        } else {
          // 流式断尾兜底：若前面已有分片成功但末尾 update/complete 失败，只静态补发未送达的尾巴文本，既不丢尾也不重发前文
          const rawTail = this.writer?.unsentTail ?? '';
          const tailToSend = (() => {
            if (!rawTail) return '';
            if (!this.stripFn) return rawTail.trim();
            // 1) 若已送达前缀停在未闭合围栏代码块内，临时补回开启围栏再清洗，防止误删代码块内的 <think> 示例；
            //    若切分点同时在块内句中（未换行），追加零宽前缀一并防止 stripTimeHead 误删句中 [HH:MM]
            const openFence = this.writer?.unsentTailOpenFence ?? null;
            const midLine = this.writer ? !this.writer.unsentTailStartsAtLineHead : false;
            if (openFence) {
              const prefix = midLine ? `${openFence}\n\u2060` : `${openFence}\n`;
              const cleaned = this.stripFn(`${prefix}${rawTail}`);
              const restored = cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : cleaned;
              return restored.trim();
            }
            // 2) 若尾文切分点处于句中，临时加零宽不可见前缀防 stripTimeHead 误删句中 [HH:MM]
            if (midLine) {
              return this.stripFn(`\u2060${rawTail}`).replace(/^\u2060/, '').trim();
            }
            return this.stripFn(rawTail).trim();
          })();
          if (tailToSend) {
            try {
              this.logger.warn(`im-qqbot: 流式末尾未完整送达，静态补发尾巴 (${tailToSend.length} 字符)`);
              await sendRichOutbound(
                this.bot,
                this.record.replyTarget,
                tailToSend,
                this.limit,
                this.cwd,
                (m) => this.logger.error(m),
                this.resolveTarget,
                this.chunkTarget,
                this.onBlockSent,
                this.refLookup,
                this.onSendError,
                { source: 'assistant/message', ...(this.extCaps ?? {}) },
              );
            } catch (err) {
              this.logger.error(`im-qqbot: 流式断尾补发失败: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (this.mediaSegments.length > 0) {
            // ★ 4.1（第三版修正）：流式已经把**正文**发出去了，这里只补**媒体段** ——
            //   `sendRichOutbound` 只解析 `[MEDIA:...]` 并调 `sendMedia()`，正文不会再发一遍。
            const mediaText = this.mediaSegments.join('\n');
            this.mediaSegments.length = 0;
            try {
              await sendRichOutbound(
                this.bot,
                this.record.replyTarget,
                mediaText,
                this.limit,
                this.cwd,
                (m) => this.logger.error(m),
                this.resolveTarget,
                this.chunkTarget,
                this.onBlockSent,
                this.refLookup,
                this.onSendError,   // ★ 4.1（第三版修正）：降级路径也要能通知内容违规
                { source: 'assistant/message', ...(this.extCaps ?? {}) },
              );
            } catch (err) {
              this.logger.error(`im-qqbot: 流式后补发媒体失败: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }

        if (!this.buffer.trim()) break;   // 没有新 chunk 了 → 收工
      }
    } catch (err) {
      this.logger.error(`im-qqbot: flush failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.flushing = false;
    }
  }

  /** 取消（异常/丢弃），中止流式并清空缓冲 */
  public cancel(): void {
    this.cancelled = true;
    try { this.writer?.abort(); } catch { /* 已结束 */ }
    this.buffer = '';
    // ★ 4.1（第三版修正）：媒体过滤的状态一并清掉（否则下一轮可能带着上一轮的残段）
    this.pendingTail = '';
    this.inMedia = false;
    this.mediaBuf = '';
    this.mediaSegments.length = 0;
    this.writerFed = false;
    // ★ 4.1：标记 writer 已终结 —— 之后即使还有 `append()`（重试的旧帧晚到）也不会再喂给已中止的流
    this.writerFinished = true;
    // ★ 4.1（第十七版修正）：把流式路径的中间状态一并清干净，
    //   否则下一轮会带着上一轮残段（乱序 / 误撤回）。
    this.recallPending = '';
    this.pendingRecalls = [];
    this.mediaDepth = 0;
    this.mediaClose = ']';
  }
}
