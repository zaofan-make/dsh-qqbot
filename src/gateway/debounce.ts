/**
 * debounce.ts — 延迟聚合回复(2026-09-05 新增; 与"群冷却"融合的终版)
 *
 * 要解决的问题: 用户连发 N 句, AI 只回第一句 / 上下文顺序倒置。
 *
 * 链路位置: 插在群冷却中间件**之前**(middleware-setup 第6.6步)。所有群消息(普通/@)与私聊
 * 先聚合进 per-peer 窗口(peerKey = group:<groupOpenid> | c2c:<senderId>), 冷却中间件收不到被吞的消息。
 *
 * 窗口/触发: 有新消息(按 QQ 服务器时间戳更新)就重置计时; 静默 X 秒 或 攒满 Y 条 → 尝试派发。
 *
 * 派发判定(与群冷却融合):
 *  - 窗口含 @: @ 无视冷却, 随时整批派发(只多等 debounce 静默)。
 *  - 群普通(无@): 距上次普通派发不足 freeIntervalSec → 窗口保留继续攒, 冷却结束再整批
 *    按服务器时间序一次综合回(两次"批派发"仍 ≥60s, 防刷屏语义保留; 冷却是 60s 级的、聚合是 3s 级的, 不再打架)。
 *  - 私聊: 无冷却, 直接派发。
 *
 * 派发内容(防倒序): 以 store(mediaHistoryBuffer 记录的全量, 含被吞消息)为权威,
 * 与窗口合并去重后按服务器时间戳升序: current = 时间序最后一条; 窗口内更早的 @ 消息在 history 里补
 * " (@you)" 标注(与 current 同款 @ 事实标注, 回不回由 AI 按守则判, 插件不注入回复指令);
 * 其余按序进 [Chat history]。私聊无 store → 窗口文本按序拼接+合并附件成合成消息直连。
 *
 * 斜杠命令(以 / 开头)不聚合直放行: 保 /approve /bot-stop 等命令的即时性。
 * debounce.enabled=false 或 @ 秒回(mentionDelayed=false) → 直放行, 交回下方群冷却中间件与既有链路。
 *
 * 配置: config.behavior.debounce { enabled, silenceSec, maxMsgs, mentionDelayed } + behavior.freeIntervalSec, 每次现读(live 热更)。
 * ⚠️ 本地手改功能: 同步纪律同 middleware-setup.ts 内群冷却中间件(改完保持 src 与部署 dist 一致)。
 */
import type { Middleware, MiddlewareContext, HistoryEntry } from '@tencent-connect/qqbot-nodejs';
import { healStuckTurn } from '../session/turn-activity.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ImQQBotConfig } from '../config.js';
import { dataRootOf , stickerDirOf} from './data-root.js';
import type { SessionManager } from '../session/index.js';
import type { Logger, RawAttachment } from '../types.js';
import { handleInbound, buildQuotePart, escapeFakeSenderTag, escapeFakeHistoryTag, escapeBodyQuotes } from '../transport/inbound.js';
import { downloadFileAttachments, type DownloadedFile } from '../transport/attachment.js';
import { existsSync } from 'node:fs';
import { resolveInterjectOwner } from '../session/interject-owner.js';
import { getHistoryStore, historyGroupKey, clearGroupHistory } from '../features/history-store.js';
import { lookupImagePath } from '../features/image-path-cache.js';
import { lookupScopedImImagePath } from '../im-bridge/media.js';
import { aggKeyOf, pushAggImage } from '../features/image-aggregate.js';
import { onPeerReset } from '../features/pending-silent.js';
import { applyInjectRules } from '../transport/inject-rules.js';
import { appendFileSync } from 'node:fs';
import { extractSlashCommandTextForSelf, replaceBotMention, stripLeadingMentions, type MentionLike } from '../shared/mention-clean.js';
import { formatOtherBotLabel, isMessageFromBot } from '../shared/bot-attribution.js';
import { extractQqNudge } from '../shared/qq-nudge.js';
import { peerOfMessage } from '../shared/peer-key.js';
import { resolveMentionNames } from '../features/chat-ledger.js';
import { join } from 'node:path';

/** 运行时可配字段(全部可缺省, 缺省回落默认值) */
interface DebounceCfg {
  enabled?: boolean;
  silenceSec?: number;
  maxMsgs?: number;
  mentionDelayed?: boolean;
  /** 2026-10-07 主人定: 回合(LLM 正在思考/输出)中新消息走 queue=排队(默认) 还是 interject=插话 */
  busySendMode?: 'queue' | 'interject';
}

const DEFAULTS: Required<DebounceCfg> = {
  enabled: true,
  silenceSec: 3,
  maxMsgs: 10,
  mentionDelayed: true,
  busySendMode: 'queue',
};

/** 窗口内单条消息的最小形状(展开拷贝, 不持有中间件 ctx 引用) */
interface DebounceEntry {
  msg: Record<string, unknown>;
  wasMentioned: boolean;
  /** QQ 服务器下发时间戳(ms)。QQ 官方事件推送可能乱序, 窗口排序/计时一律以此为准 */
  ts: number;
  /** 中间件处理结果(语音转写等)。插话只有文本通道, 要靠它把 [语音] 的转写文本带出去 */
  processed?: unknown;
  /**
   * ★ 2026-10-12：这条被**入站扩展强制入站**（`ctx.forceWake()` 写的 `ctx.state.qqInboundForceWake`）。
   * 为什么要存到窗口条目上：群消息先被本层吞进窗口，flush 时**新建**一个 state 交给 handleInbound，
   * 上游挂在 ctx.state 上的标记不带上就丢了 —— forceWake 会在 "群冷却等待" 这一步被吃掉。
   */
  forceWake?: boolean;
  /**
   * ★ 2026-12-18：这条被入站扩展标记为「仅静默入站不唤醒 AI」（`ctx.silentOnly()` 写的 `ctx.state.qqInboundSilentOnly`）。
   * 同一窗口里全部条目都是 silentOnly（且无 forceWake）才不唤醒；若用户关闭开关后紧接着发了一句正常消息，
   * 整窗合并后正常唤醒 AI（把前面静默攒的图和说明一起带进去）。
   */
  silentOnly?: boolean;
  silentOnlyReason?: string;
  /** 上游持久化入站去重认领句柄：入窗后在真正派发完成时 commit，窗口丢弃/重置/异常时 release */
  ingressClaim?: { commit: () => void; release: () => void };
}

interface DebounceWindow {
  entries: DebounceEntry[];
  /** 2026-10-01: 窗口内最新一条消息的**引用**（quoteRef 解析好的 ctx.state.quote）——
   *  flush 时必须带给 handleInbound，否则当前消息的引用块永远是空的（见下方 patch 注释）。 */
  quote?: unknown;
  /** 2026-10-01: 「消息 id → 该条消息的引用」—— 引用块必须跟着**它自己那条**消息走，
   *  否则会把 A 的附件和 B 的引用拼成一条（主人实测："引用块被挂到上一条消息上"）。 */
  quoteByMsg?: Map<string, unknown>;
  timer: NodeJS.Timeout | null;
  /** 是否因「LLM 回合中」defer 过(主人定 2026-09-07): 只有这类聚合才带系统时间提示;
   *  原版 debounce 的"等用户连发完综合回"是正常对话, 不加提示。 */
  turnDeferred?: boolean;
  /** 2026-12-18：本窗口包含因忙回合重排队的静默批次，同 peer 后续串行任务不得越过它抢先派发 */
  silentRequeued?: boolean;
  /** 2026-12-18：已成功落盘的文件缓存（原 URL → DownloadedFile），忙回合重排队后直接复用，避免重下失败丢文件 */
  preDownloadedByUrl?: Map<string, DownloadedFile>;
  /** 2026-12-23：按账号隔离的只读名称回退查询（供 flush 重建 state 与插话 @昵称 透传，避免污染 group-members.jsonl） */
  nameLookup?: (id: string) => string | undefined;
  /**
   * 首次因「回合忙」被 defer 的时刻（ms）。
   *
   * 2026-09-15 主人报「发完语音之后消息全都不进来了」时加的兜底：
   *   原逻辑是**每 800ms 重查一次、一直等 turn/end**（代码注释原话："无时间上限"）。
   *   可一旦某个回合**没能正常结束**（语音那轮卡住 / 宿主没发 turn/end / 进程异常），
   *   `record.turnActive` 就永远是 true → 该会话后面**所有消息被无限攒着、永不派发**，
   *   表现就是"机器人哑了"。
   * 现在：等超过 BUSY_MAX_WAIT_MS 就**强制放行**（日志留一条 warn），保证消息永远堵不死。
   */
  busySince?: number;
}

/**
 * 「回合忙」最多等多久（ms）—— 超时强制放行。
 *
 * 3 分钟：正常回合（哪怕连着调十几个工具、跑长命令）都够；超过基本可以认定是异常卡死。
 * ⚠️ 这条兜底的意义不在"性能"，而在**可用性**：宁可偶尔让两条消息挤进同一个回合，
 *    也不能让一个卡住的回合把整个会话的消息通道永久堵住。
 */
const BUSY_MAX_WAIT_MS = 3 * 60_000;

/** 解析消息服务器时间戳(ISO 字符串或 ms 数字; 解析失败回落"到达时刻"兜底) */
function msgTs(msg: Record<string, unknown>): number {
  const raw = msg.timestamp;
  const n = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
  return Number.isFinite(n) ? n : Date.now();
}

function num(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/** 窗口条目与 store 历史合并后的一条（`wasMentioned` = 这条**到底算不算被 @**） */
export interface MergedWindowItem {
  messageId: string;
  ts: number;
  msg?: Record<string, unknown>;
  content?: string;
  senderId?: string;
  senderName?: string;
  wasMentioned?: boolean;
  me?: boolean;
  isBot?: boolean;
}

/**
 * 把「store 群历史」与「当前窗口条目」合并去重、按服务器时间序排好。
 *
 * ⚠️ 这里是"到底算不算被 @ 了"的**最终裁定点**（2026-10-12 为此单独抽成可单测的纯函数）：
 *   · store 条目上的 `mentioned` 是链上**第 4 步**（media-history，在 mentionGate **之前**）
 *     按**平台原始信号**写进去的；
 *   · 窗口条目上的 `wasMentioned` 是**晚于 mentionGate**（可能已被用户入站扩展改写）的判定。
 * 后者才是最终判定 ⇒ 命中同一条时**以窗口条目为准**。
 *
 * 反面教训（原实现 `if (e.wasMentioned) hit.wasMentioned = true;`，**只升不降**）：
 *   入站扩展把 `ctx.state.mention.wasMentioned` 压成 false 也没用 —— 会被 store 的
 *   `mentioned:true` 顶回来 ⇒ 静默 X 秒后照样强制唤醒；该条还会带着 mentioned 进历史行，
 *   被 inbound 的聚合加权聚成 `aggMentioned=true`。即"看起来拦住了，其实是假动作"。
 * 真 @ 时两个来源同源同值（都是平台信号）⇒ 改成"以窗口为准"没有任何回归。
 */
export function mergeWindowWithStore(storeHist: HistoryEntry[], entries: DebounceEntry[]): MergedWindowItem[] {
  const merged: MergedWindowItem[] = storeHist.map(h => {
    const ext = h as { mentioned?: boolean; me?: boolean; isBot?: boolean; bot?: boolean };
    const isSelfH = ext.me === true || h.senderId === 'self';
    return {
      messageId: h.messageId,
      ts: h.timestamp || 0,
      content: h.content,
      senderId: h.senderId,
      senderName: h.senderName,
      // 2026-09-15 修: store 条目上的[@过bot]标记要接过来(media-history 写入的 mentioned),
      //   否则只有[当前还在窗口里]的那条能靠 entries 循环补上, store 来源的会丢。
      wasMentioned: ext.mentioned === true,
      ...(isSelfH ? { me: true } : {}),
      ...(!isSelfH && (ext.isBot === true || ext.bot === true) ? { isBot: true } : {}),
    };
  });
  for (const e of entries) {
    const id = String(e.msg.messageId ?? '');
    const isSelfEntry = e.msg.me === true || String(e.msg.senderId ?? '') === 'self';
    const isOtherBotEntry = !isSelfEntry && isMessageFromBot(e.msg);
    // ⚠️ 空 messageId(合成消息, 如 /资源 求助)不参与去重 —— 否则同一窗口里的第二条会被当"重复"吞掉
    const hit = id ? merged.find(m => m.messageId === id) : undefined;
    if (hit) {
      // ★ 2026-10-12 修（入站扩展点配套的真 bug）：**以窗口条目为准**，不能只升不降。
      //   窗口条目 = 链上实时判定（mentionGate 之后、可能已被 .qqbot-extensions/inbound/*.mjs 改写）；
      //   store 条目 = 链第 4 步的原始平台信号。分歧只可能出现在"被入站扩展压掉 @ 判定"的那种。
      hit.wasMentioned = e.wasMentioned === true;
      if (isSelfEntry) { hit.me = true; hit.isBot = false; }
      else if (isOtherBotEntry) hit.isBot = true;
      // ⚠️ 2026-09-10 去重(主人实测: "图片链接重复两次, 那不是又回原来的长上下文咯?"):
      //   store 条目只带 foldMedia 折叠文本(`[图片: url]` / `[语音: url]`), **窗口条目才带
      //   原始 content + attachments**。命中时若不给 hit 补 msg, current 就会取 store 版本,
      //   于是附件 URL 在上下文里出现两次: 折叠文本一次 + Layer4 的 `- Image: 名 → url` 一次。
      //   补上后: current 走 cur.msg(原始 content, 附件交给 Layer4 描述), history 仍用折叠文本。
      if (!hit.msg) hit.msg = e.msg;
    } else {
      merged.push({
        messageId: id, ts: e.ts, msg: e.msg, wasMentioned: e.wasMentioned,
        // 从 msg 提上来: 合成消息(如 /资源 求助)的 senderName 只在 msg 里, 不带上历史行会渲染成 []
        senderId: String(e.msg.senderId ?? ''), senderName: String(e.msg.senderName ?? ''),
        ...(isSelfEntry ? { me: true } : {}),
        ...(isOtherBotEntry ? { isBot: true } : {}),
      });
    }
  }
  merged.sort((a, b) => a.ts - b.ts);
  return merged;
}

// ══════════════════════════════════════════════════════════════
// 插话模式(2026-10-07 主人定) —— 回合进行中不等 turn/end, 直接插到下个轮次边界
// ══════════════════════════════════════════════════════════════

/** 插话目标: 只要宿主 agent 有 inject 能力就行(结构化类型, 不绑具体 record 类型) */
interface InterjectTarget {
  agent?: unknown;
  /** 本回合已插话次数(写在 record 上; 用于逐次缩短提示) */
  interjectSeq?: number;
}

/** 现读设置(live 热更): 回合中消息策略。缺省/未知值一律当 queue(排队=现状, 最安全) */
function busySendModeOf(config: ImQQBotConfig): 'queue' | 'interject' {
  const raw = (config.behavior as { debounce?: { busySendMode?: unknown } } | undefined)?.debounce?.busySendMode;
  return raw === 'interject' ? 'interject' : 'queue';
}

/**
 * 插话提示 —— ★ 2026-10-10 主人定：**不再显示任何提示**（插话只注入群友消息本身）。
 *
 * 演变史（供以后想改回时参考）：
 *   · 2026-10-07 主人定"每句都提示"（原话："还是每句都提示(插话, 不要轻易改变当前任务)"）；实为
 *     `'[插话] 你思考/输出期间群友新发的消息(非对你的回应): 先做完当前任务, 再按需回应。'`；
 *   · 2026-10-09 追加"同回合第二次以后继续缩短省 token"（三级递减）；
 *   · 2026-10-10 主人定**全部去掉** —— 这些提示本身也要进上下文、白占 token，而"先做完当前任务"
 *     这层语义模型本来就知道（配合 `reply_gate` 一起用更没必要）。
 *
 * ⚠️ 结构保留：想恢复提示，只要把对应的句子填回 INTERJECT_NOTES 即可（空数组 = 不带任何前缀）。
 */
const INTERJECT_NOTES = [
  // ★ 2026-10-29（issue #28）：2026-10-10 曾把提示**整段删光**（省 token），
  //   代价是插话内容变成**裸的 `[昵称] 内容`** 追加在工具调用之后 —— 没有任何"这是别人在说话、
  //   不是等你接的台词"的标记，正好是"续写聊天记录/代写台词"最直接的燃料。
  //   这里恢复成一个**极短**标记（4 个字符），只当格式锚，不再带任何指令句。
  '(插话)',
];

/**
 * 「本回合是被意外中止的」标记（2026-10-10 主人定）。
 *
 * 背景：插话前缀（"[插话]…先做完当前任务"）只在**回合确实还在跑**时才有意义。
 * 但"停止生成"、闸门 self-cancel、崩溃恢复这些路径收尾后，宿主那边这一步是 aborted/interrupted，
 * 而会话记录的 `turnActive` 未必立刻翻掉 ⇒ 之后插进来的消息会被**误标**成"[插话]"，
 * 面板上就冒出一串"[插话] 又有群友新消息…"（主人实测）。
 * ⇒ 由 session-manager 在收到 aborted/interrupted 决策时打点；TTL 内这类消息**不带任何前缀**。
 *   （正常跑着的回合：照旧带前缀，行为不变。）
 */
const ABORTED_TTL_MS = 5 * 60 * 1000;
const abortedAt = new Map<string, number>();
export function markTurnAborted(sessionId: string): void {
  try {
    const k = String(sessionId || '');
    if (!k) return;
    const now = Date.now();
    // 刷新插入顺序，确保重复中止的会话位于队尾（按最近中止时间保鲜）
    abortedAt.delete(k);
    abortedAt.set(k, now);
    if (abortedAt.size > 128) {
      for (const [sid, ts] of abortedAt) {
        if (now - ts > ABORTED_TTL_MS) abortedAt.delete(sid);
      }
    }
  } catch { /* ignore */ }
}
function turnAbortedRecently(sessionId: string | undefined): boolean {
  const k = String(sessionId || '');
  if (!k) return false;
  const t = abortedAt.get(k);
  if (!t) return false;
  if (Date.now() - t > ABORTED_TTL_MS) { abortedAt.delete(k); return false; }
  return true;
}

/** 按"本回合已插话次数"取提示；**该会话刚被中止** ⇒ 返回空串（那批消息不是"插话"） */
function interjectNoteFor(seq: number, sessionId?: string): string {
  if (turnAbortedRecently(sessionId)) return '';
  const i = Math.min(Math.max(0, Math.floor(Number(seq) || 0)), INTERJECT_NOTES.length - 1);
  return INTERJECT_NOTES[i] ?? INTERJECT_NOTES[0]!;
}

function shortSender(v: unknown): string {
  const s = escapeBodyQuotes(
    String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/\[/g, '［').replace(/\]/g, '］'),
  ).trim();
  if (!s) return '群友';
  return s.length > 8 ? '…' + s.slice(-6) : s;
}

/** 从中间件处理结果里取语音转写(插话走纯文本通道, 语音必须转成字才看得到) */
function voiceTextOf(processed: unknown): string {
  if (!Array.isArray(processed)) return '';
  const parts: string[] = [];
  for (const pa of processed) {
    const o = pa as { type?: unknown; voiceText?: unknown };
    if (String(o?.type ?? '') === 'voice' && typeof o.voiceText === 'string' && o.voiceText.trim()) {
      parts.push(o.voiceText.trim());
    }
  }
  return parts.join(' / ');
}

function resolveInterjectImagePath(
  url: string,
  dataRoot?: string,
  chatKey?: string,
  stickerDir?: string,
): string | undefined {
  if (!url) return undefined;
  if (/^(?:im-media:|satori:)/i.test(url)) {
    return chatKey && dataRoot ? lookupScopedImImagePath(dataRoot, chatKey, url, undefined, stickerDir) : undefined;
  }
  return lookupImagePath(url);
}

/** 附件摘要: 图片优先给本地路径(收藏中间件已落盘, 省 token 且 AI 能直接读盘) */
function attachmentNote(
  atts: unknown,
  processed: unknown,
  imgCtx?: { dataRoot?: string; chatKey?: string; stickerDir?: string },
): string {
  if (!Array.isArray(atts) || atts.length === 0) return '';
  const out: string[] = [];
  for (const raw of atts) {
    // ★★ 2026-10-15 修：**真实字段是 `content_type`（snake_case）** ★★
    //   证据：`src/types.ts` 的 `RawAttachment`（注释明写"snake_case 字段，来自 QQ 网关
    //   C2C_MESSAGE_CREATE"）字段为 `content_type` / `filename` / `url` / `asr_refer_text`。
    //   这里原来只读 `a.type` ⇒ 恒为空串 ⇒ 所有分支都进不去 ⇒ 插话正文只剩 "(无文字内容)"，
    //   群里发的图/文件在插话模式下**完全看不到链接**（主人实测踩到）。
    //   三种命名都读（content_type / contentType / type），向后兼容。
    const a = raw as {
      type?: unknown; contentType?: unknown; content_type?: unknown;
      url?: unknown; filename?: unknown;
    };
    const t = String(a?.content_type ?? a?.contentType ?? a?.type ?? '');
    const url = String(a?.url ?? '');
    if (t.includes('image')) {
      const local = url ? resolveInterjectImagePath(url, imgCtx?.dataRoot, imgCtx?.chatKey, imgCtx?.stickerDir) : undefined;
      out.push(`[图片: ${local ?? (url || '（无链接）')}]`);
    } else if (t === 'voice' || t.includes('audio')) {
      const vt = voiceTextOf(processed);
      out.push(vt ? `[语音] ${vt}` : '[语音]');
    } else if (t.includes('video')) {
      // ★ 原来只有 "[视频]"、丢了链接 ⇒ 补上
      out.push(url ? `[视频: ${url}]` : '[视频]');
    } else if (t.includes('file') || t.includes('application') || t.includes('zip') || t.includes('octet')) {
      // ★ 原来只有文件名、丢了链接 ⇒ 补上（群友发压缩包时最关键）
      out.push(`[文件: ${String(a?.filename ?? '') || '未知'}${url ? ' ' + url : ''}]`);
    } else if (t) {
      // 兜底：认不出的类型也把原始类型 + 链接带出去，别再静默丢
      out.push(`[附件(${t}): ${String(a?.filename ?? '') || ''}${url ? ' ' + url : ''}]`.replace(/\s+/g, ' '));
    }
  }
  return out.join(' ');
}

/**
 * 把窗口这批消息拼成一条插话文本(带发送者标签; 当时 @ 过她的补 (@you), 与正常派发同款事实标注)。
 *
 * ★ 2026-11-02（主人实测：插话里丢了引用）：`[麦克斯韦] 把这条里的链接2和3放进同一个里面`
 *   —— "这条"指的是他引用的那条消息，而插话只拼了正文，引用块整个没带 ⇒ 她根本不知道"这条"是什么。
 *   窗口里其实**已经按 messageId 存了每条的引用**（`w.quoteByMsg`，见 recordEntry），
 *   这里按 messageId 取出来，用与正常派发相同的 `buildQuotePart()` 拼在前面。
 */
export function buildInterjectText(
  entries: DebounceEntry[],
  note: string,
  quoteByMsg?: Map<string, unknown>,
  stickerDir: string = '',
  dataRoot?: string,
  nameLookup?: (id: string) => string | undefined,
): string {
  const lines: string[] = [];
  for (const e of entries) {
    const m = e.msg as {
      kind?: unknown; groupOpenid?: unknown;
      content?: unknown; senderName?: unknown; senderId?: unknown;
      attachments?: unknown; messageId?: unknown; platformRef?: { chatKey?: string };
      mentions?: MentionLike[];
    };
    const chatKey = String(m.platformRef?.chatKey ?? '').trim() || undefined;
    const atts = attachmentNote(m.attachments, e.processed, { dataRoot, chatKey, stickerDir });
    // 先把 @自己 的 32 位 openid 清洗成 `@bot`（与 inbound.ts / media-history.ts 同口径），
    // 避免落入下方 resolveMentionNames 后因机器人不在群成员台账而被兜底截成 `@前6位`。
    const rawContent = replaceBotMention(
      String(m.content ?? '').trim(),
      Array.isArray(m.mentions) ? m.mentions : undefined,
      e.wasMentioned,
    );
    const gid = m.kind === 'group' ? String(m.groupOpenid ?? '').trim() : '';
    const resolvedContent = gid ? resolveMentionNames(rawContent, stickerDir, gid, nameLookup) : rawContent;
    const body = [resolvedContent, atts].filter(Boolean).join(' ') || '(无文字内容)';
    // 引用块（有才拼；超长截断交给 buildQuotePart 内部逻辑）
    let quotePart = '';
    const mid = String(m.messageId ?? '');
    const q = mid && quoteByMsg ? quoteByMsg.get(mid) : undefined;
    if (q) {
      try {
        quotePart = buildQuotePart(q as never, stickerDir, { dataRoot, chatKey });
        // 插话是"即时补料"，引用太长会白吃 token ⇒ 超过 400 字就截断并提示用 quote_view
        if (quotePart.length > 400) {
          quotePart = quotePart.slice(0, 400) + '\n…（引用过长已截断）\n[/引]\n';
        }
      } catch { quotePart = ''; }
    }
    const nudge = extractQqNudge(m);
    const isSelfInterject = (m as { me?: boolean }).me === true || String(m.senderId ?? '') === 'self';
    const isOtherBotInterject = !isSelfInterject && isMessageFromBot(m);
    const senderLabel = isSelfInterject
      ? '你'
      : (isOtherBotInterject
        ? formatOtherBotLabel(String(m.senderName ?? ''), String(m.senderId ?? ''))
        : shortSender(m.senderName ?? m.senderId));
    const tag = nudge ? `[${senderLabel} · 戳一戳]` : `[${senderLabel}]`;
    if (nudge) {
      const safeBody = escapeBodyQuotes(escapeFakeHistoryTag(escapeFakeSenderTag(body)));
      lines.push(`${quotePart}${tag}: "${safeBody}"${e.wasMentioned ? ' (@you)' : ''}`);
    } else {
      lines.push(`${quotePart}${tag} ${body}${e.wasMentioned ? ' (@you)' : ''}`);
    }
  }
  if (lines.length === 0) return '';
  return `${note}\n${lines.join('\n')}`;
}

/**
 * 合并单聊（C2C）防抖窗口内的多条消息：
 *  - 若整批均为普通消息或均为戳一戳，保留末条元数据（全戳一戳时由 inbound.ts 在外层标签打 `· 戳一戳`）；
 *  - 若批内混有戳一戳与普通消息（「先戳后说话」或「先说话后戳」），仅给戳一戳行加 `[戳一戳] ` 前缀并转义假标签，
 *    同时剥离合成消息上的 nudge/msgType=104，避免普通消息被整批误标为戳一戳或丢失戳一戳语义。
 */
export function mergeC2cDebounceEntries(
  entries: DebounceEntry[],
  fallbackMsg: Record<string, unknown>,
): { merged: Record<string, unknown>; allAtts: unknown[]; base: Record<string, unknown> } {
  const nudges = entries.map((e) => extractQqNudge(e.msg));
  const nudgeCount = nudges.filter(Boolean).length;
  const isMixedNudgeBatch = nudgeCount > 0 && nudgeCount < entries.length;

  const textLines: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const raw = String(entries[i]?.msg.content ?? '').trim();
    if (isMixedNudgeBatch && nudges[i]) {
      const safe = escapeFakeHistoryTag(escapeFakeSenderTag(raw));
      if (!safe) textLines.push('[戳一戳]');
      else if (safe.startsWith('[戳一戳]')) textLines.push(safe);
      else textLines.push(`[戳一戳] ${safe}`);
    } else if (raw) {
      textLines.push(raw);
    }
  }

  const allAtts: unknown[] = [];
  for (const e of entries) {
    const a = (e.msg as { attachments?: unknown[] }).attachments;
    if (Array.isArray(a) && a.length > 0) allAtts.push(...a);
  }
  const lastEntry = entries[entries.length - 1];
  const base = (lastEntry?.msg ?? fallbackMsg) as Record<string, unknown>;
  const merged: Record<string, unknown> = {
    ...base,
    content: textLines.join('\n'),
    attachments: allAtts.length > 0 ? allAtts : undefined,
  };
  if (isMixedNudgeBatch) {
    delete merged.nudge;
    if (nudges[entries.length - 1] || merged.msgType === 104 || merged.messageType === 104) {
      merged.msgType = 0;
      if ('messageType' in merged) merged.messageType = 0;
    }
    if (!String(merged.senderName ?? '').trim()) {
      for (let i = 0; i < entries.length; i += 1) {
        const candidateName = String(entries[i]?.msg.senderName ?? '').trim() || nudges[i]?.from.displayName || '';
        if (candidateName) {
          merged.senderName = candidateName;
          break;
        }
      }
    }
  }
  return { merged, allAtts, base };
}

/**
 * 插话注入: agent.inject = dsh 底层 `send(msg,'next-step',wakeup:false)`
 * (不唤醒、不拆 tool_calls → 宿主在下个 step 组包时带上, 她本轮就读到了)。
 * @returns true=已插进去(调用方清窗口); false=没有注入能力 / 注入抛错(调用方回落原排队逻辑, 消息不丢)
 */
function interjectBatch(
  rec: InterjectTarget,
  entries: DebounceEntry[],
  logger: Logger,
  quoteByMsg?: Map<string, unknown>,
  stickerDir = '',
  agg?: { enabled: boolean; max: number; dataRoot?: string },
  /**
   * ★ 2026-11-07 主人实测：**插话不走 handleInbound**，于是「自定义小提醒」不会触发。
   *   这里把配置传进来，在拼完插话文本后补跑一遍规则（与正常入站同一套）。
   */
  injectRules?: { rules?: unknown; imageHint?: boolean },
  nameLookup?: (id: string) => string | undefined,
): boolean {
  const a = rec.agent as { inject?: (m: unknown) => void } | undefined;
  if (!a || typeof a.inject !== 'function') return false;
  // 逐次缩短提示(2026-10-09): 本回合第 n 次插话就用第 n 档; 注入成功后才 +1（失败回落排队，不算插过）
  const seq = Number(rec.interjectSeq) || 0;
  // ★ 2026-11-02：把窗口上按 messageId 存的引用一起带上（否则插话里"这条"指代不明）
  let text = buildInterjectText(entries, interjectNoteFor(seq, (rec as { sessionId?: string }).sessionId), quoteByMsg, stickerDir, agg?.dataRoot, nameLookup);
  if (!text) return false;
  // 自定义小提醒：插话这条路径原本完全绕过了 handleInbound，规则不会生效（主人实测发现）。
  // 这里补跑一遍，拿"这一批最后一条消息"当判定样本（够用：规则看的是图片/链接/关键词）。
  try {
    if (injectRules && Array.isArray(injectRules.rules) && injectRules.rules.length > 0) {
      const last = entries[entries.length - 1];
      const lastMsg = (last?.msg ?? {}) as { content?: string; attachments?: unknown[] };
      text = applyInjectRules(text, lastMsg as never, injectRules.rules as never, logger, injectRules.imageHint !== false);
    }
  } catch { /* 规则失败不影响插话 */ }
  // ★ 2026-11-06（主人指出）：插话正文里明明已经带了 `[图片: 本地路径]`，那张图却进不了聚合缓冲 ——
  //   因为插话这条路**不经过 handleInbound**，环形缓冲只在那边入料。
  //   这里补一手：插话的图同样落进缓冲，等下一次正常唤醒时跟着长图一起进上下文（不会丢）。
  try {
    if (agg?.enabled) {
      for (const e of entries) {
        const m = e.msg as {
          kind?: string; peerId?: string; groupOpenid?: string; senderId?: string; senderName?: string;
          attachments?: unknown; platformRef?: { chatKey?: string };
        };
        const pInfo = peerOfMessage(m);
        const key = aggKeyOf(agg.dataRoot, pInfo.scope, pInfo.peerId);
        const by = String(m.senderName || m.senderId || '某人');
        const chatKey = String(m.platformRef?.chatKey ?? '').trim() || undefined;
        const atts = Array.isArray(m.attachments) ? m.attachments : [];
        for (const raw of atts) {
          const a = raw as { content_type?: unknown; contentType?: unknown; type?: unknown; url?: unknown };
          const t = String(a?.content_type ?? a?.contentType ?? a?.type ?? '');
          if (!t.includes('image')) continue;
          const url = String(a?.url ?? '');
          let p = url ? resolveInterjectImagePath(url, agg.dataRoot, chatKey, stickerDir) : undefined;
          // 兜底：缓存没命中时，从「附件摘要」同款逻辑再解析一次（那条路会走图库台账反查）
          if (!p) {
            const note = attachmentNote([raw], e.processed, { dataRoot: agg.dataRoot, chatKey, stickerDir });
            const mm = /\[图片:\s*([^\]]+)\]/.exec(note);
            const cand = mm?.[1]?.trim();
            if (cand && /[\\/]/.test(cand)) p = cand;
          }
          if (p) pushAggImage(key, p, by, agg.max);
        }
      }
    }
  } catch { /* 聚合缓冲失败不影响插话 */ }
  try {
    a.inject(createUserMessage({
      content: [{ type: 'text' as const, text }],
      source: { kind: 'user' as const },
    }));
    rec.interjectSeq = seq + 1;
    // ★ 2026-11-05（主人定）：插话成功 = 这一回合**解除 web 静默**，从此**全部放行**直到回合结束。
    //   （场景：用户在 DSH 界面里发起回合 → 正文本来不发 QQ；但 QQ 群里有人插话，
    //     说明那边有人在等回复 ⇒ 后面所有正文块都要发出去。）
    (rec as { interjectLifted?: boolean }).interjectLifted = true;
    return true;
  } catch (err) {
    logger.warn?.(`[debounce] 插话注入失败(回落排队): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

const cooldownTokens = new WeakMap<Map<string, number>, Map<string, number>>();
let cooldownSeq = 0;

/**
 * 原子预占冷却时间戳并返回带归属令牌校验的回滚句柄：
 * 当父群与多个子话题共享同一个冷却键时，仅当桶中该键仍属于本次预占（未被后续派发覆写）时，
 * `restore()` 才会恢复旧值，避免话题 A 低分回滚把话题 B 刚写入的有效冷却一并抹除。
 */
export function reserveCooldownSlot(
  bucket: Map<string, number>,
  cooldownKey: string,
  now: number = Date.now(),
): { prev: number | undefined; restore: () => void } {
  const prev = bucket.get(cooldownKey);
  let tokens = cooldownTokens.get(bucket);
  if (!tokens) {
    tokens = new Map();
    cooldownTokens.set(bucket, tokens);
  }
  const token = ++cooldownSeq;
  bucket.set(cooldownKey, now);
  tokens.set(cooldownKey, token);
  return {
    prev,
    restore: () => {
      const curTokens = cooldownTokens.get(bucket);
      if (!curTokens || curTokens.get(cooldownKey) !== token) return;
      curTokens.delete(cooldownKey);
      if (prev === undefined) bucket.delete(cooldownKey);
      else bucket.set(cooldownKey, prev);
    },
  };
}

/**
 * 构造延迟聚合中间件(与群冷却融合, 2026-09-05 终版)。
 * 插在群冷却中间件**之前**: 所有群消息(普通/@)与私聊先聚合进 per-peer 窗口;
 * flush 时群普通消息仍受 60s 冷却约束(未过则窗口保留等冷却结束整批按时间序派发),
 * @ 消息无视冷却随时派发。
 * cooldownAt: 与 middleware-setup 群冷却中间件共享的 lastDispatchAt(groupOpenid -> 上次普通派发 ms)。
 */
/** 往聚合窗口塞合成消息的入口(2026-09-12: 扩展命令未命中 → 唤醒 AI)。
 *  关键: 与真人消息**同一个窗口**聚合 —— 人多时不会各开一回合, 省 token。 */
type InjectFn = (
  scope: 'group' | 'c2c',
  peerId: string,
  text: string,
  opts?: {
    senderId?: string;
    senderName?: string;
    wasMentioned?: boolean;
    interject?: boolean;
    asOwner?: boolean;
    ownerOpenid?: string;
  },
  owner?: unknown,
) => boolean;
const INJECTORS: InjectFn[] = [];

/** ★ 4.2：测试用 —— 当前登记的注入器数量（验证 dispose 后归零） */
export function __injectorCountForTest(): number {
  return INJECTORS.length;
}

export function injectSynthetic(
  scope: 'group' | 'c2c',
  peerId: string,
  text: string,
  opts?: {
    senderId?: string;
    senderName?: string;
    wasMentioned?: boolean;
    interject?: boolean;
    asOwner?: boolean;
    ownerOpenid?: string;
  },
  owner?: unknown,
): boolean {
  // ★ 2026-12-18（PR #155 复审 Major）：即时插话（interject:true）在多实例下必须显式指定 owner，
  //   仅单实例时允许省略，防止未指定实例时落到先注册的错误实例并自动建档。
  if (opts?.interject === true && owner === undefined && INJECTORS.length !== 1) {
    return false;
  }
  for (const fn of INJECTORS) {
    try {
      if (fn(scope, peerId, text, opts, owner)) return true;
    } catch { /* 单个实例失败不影响其它 */ }
  }
  return false;
}
export function debounceLayer(
  config: ImQQBotConfig,
  manager: SessionManager,
  logger: Logger,
  cooldownAt: Map<string, number>,
  /**
   * ★★ 4.2：可选清理钩子（**不改返回值**，避免破坏 `bot.use(debounceLayer(...))` 的调用方）。
   *
   * 为什么需要：本层持有的状态全是**实例级**的，热重建（保存连接设置后"先拆后建"）时
   * 不清理会留下：
   *   · `INJECTORS` 里一个指向**旧 manager/旧 windows** 的注入函数（永不摘除 ⇒ 越叠越多）
   *   · `windows` 里各窗口的 timer（`unref` 只保证不吊住进程，到期**照样**会调旧 flush 往旧 manager 派发）
   * 注意**不要**动 `cooldownAt`（调用方共享）和 `abortedAt`（模块级共享，多实例共用）。
   */
  onDispose?: (fn: () => void) => void,
  /** 可选控制句柄：允许上游在 /new 等会话重置时撤销该会话未派发的防抖窗口 */
  onControl?: (ctrl: { clearPeer: (key: string) => void }) => void,
): Middleware {
  const windows = new Map<string, DebounceWindow>();
  /** 按 peer 串行化后台 flush（含慢文件下载与静默落盘），防止同会话后发唤醒越过先发文件；不同 peer 仍并行 */
  const peerFlushTail = new Map<string, Promise<void>>();
  /** 按 peer 递增重置代次：clearPeer 递增后，在途未发车的旧 flush 自动作废 */
  const peerResetGen = new Map<string, number>();
  /** 已清理：在途的 `flush()` 醒来后直接退出，不再往旧 manager 派发 */
  let disposed = false;

  const settleClaims = (list: readonly DebounceEntry[], action: 'commit' | 'release'): void => {
    for (const ent of list) {
      try { ent.ingressClaim?.[action]?.(); } catch { /* ignore */ }
    }
  };

  const clearPeerWindow = (k: string): void => {
    peerResetGen.set(k, (peerResetGen.get(k) ?? 0) + 1);
    const existing = windows.get(k);
    if (existing) {
      clearTimer(existing);
      settleClaims(existing.entries, 'release');
      windows.delete(k);
    }
  };
  onControl?.({ clearPeer: clearPeerWindow });
  const resetScope = typeof manager?.resetAccountScope === 'function'
    ? manager.resetAccountScope()
    : (config.appId ? `qq:${String(config.appId).trim()}` : '');
  const offPeerReset = onPeerReset(dataRootOf(config), clearPeerWindow, resetScope);

  function runPeerFlushSerial(key: string, task: () => Promise<void>): Promise<void> {
    const prev = peerFlushTail.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(task);
    const tail = run.finally(() => {
      if (peerFlushTail.get(key) === tail) peerFlushTail.delete(key);
    });
    peerFlushTail.set(key, tail);
    return run;
  }

  /** 调序调试日志(排查官方帧序用): 默认**关闭** —— 需要时设环境变量 `DSH_QQBOT_DEBOUNCE_DBG=1` 才写
   *  → {dataRoot}/.qqbot/debounce-dbg.log。(2026-09-12: 该文件曾涨到 3.8MB, 改用开关按需开) */
  const dbgOn = !!process.env.DSH_QQBOT_DEBOUNCE_DBG && process.env.DSH_QQBOT_DEBOUNCE_DBG !== '0';
  const dbgFile = join(dataRootOf(config), '.qqbot', 'debounce-dbg.log');
  function dbg(line: string): void {
    if (!dbgOn) return;
    try {
      appendFileSync(dbgFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch { /* ignore */ }
  }

  const cfg = (): DebounceCfg => {
    const d = (config.behavior as { debounce?: DebounceCfg })?.debounce;
    return d ?? DEFAULTS;
  };

  function clearTimer(w: DebounceWindow): void {
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = null;
    }
  }

  /** 尝试派发一批(窗口内全部消息 → AI 一次综合回复)。
   *  群普通(无@)受 60s 冷却约束: 未过冷却 → 窗口保留、重排计时器, 冷却结束再整批按时间序派发。
   *  @ 消息(窗口含@)/私聊: 随时派发。 */
  async function flush(key: string, w: DebounceWindow): Promise<void> {
    // ★ 4.2：清理后在途 flush 醒来直接退出（它可能刚 await 完 getHistoryStore().list()）
    if (disposed) return;
    const pre = w.entries;
    if (pre.length === 0) {
      clearTimer(w);
      windows.delete(key);
      return;
    }
    const f0 = pre[0];
    if (!f0) {
      clearTimer(w);
      windows.delete(key);
      return;
    }
    const fKind = String(f0.msg.kind ?? '');
    const hasMention = pre.some(e => e.wasMentioned);
    // ★ 2026-10-12：窗口里只要有一条被**入站扩展强制入站**（`ctx.forceWake()`），
    //   这一批就按"必须进站"处理 —— 下面是**群冷却等待**（"冷却到没到"那一步）不再拦它。
    //   注意：forceWake **不伪造 @**（不写 wasMentioned），所以 (@you) 标注、聚合加权都不受影响。
    const hasForceWake = pre.some(e => e.forceWake === true);
    const allSilentOnly = !hasForceWake && pre.every(e => e.silentOnly === true);

    // ── LLM 回合中聚合(2026-09-07 主人定, 2026-09-11 主人改): 我正在思考/输出时, 新消息全攒着,
    //    不派发不入站 —— 无时间限制, 必须等 turn/end(record.turnActive=false)后窗口才批量 flush;
    //    只受条数约束(窗口防御上限 + maxMsgs 攒满尝试派发)。──
    {
      const recPeer = peerOfMessage(f0.msg as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string }).peerId;
      if (recPeer) {
        const busyRec = manager.findByPeer(fKind === 'group' ? 'group' : 'c2c', recPeer);
        // ★ 2026-12-06（fork 移植）：判忙之前先自愈 —— `turn/end` 一旦丢了（`/new` fork 是最典型的
        //   丢法），`turnActive` 会永远为真，这里就一直判忙、消息全攒着**永不派发**，
        //   该会话彻底哑掉、只有重启才恢复。
        if (busyRec && healStuckTurn(busyRec)) {
          try { console.warn('[debounce] 卡死回合标记已自愈 peer=' + recPeer + '（turn/end 丢失？）'); } catch { /* ignore */ }
        }
        if (busyRec?.turnActive) {
          // ★★ 插话模式(2026-10-07 主人定, 设置项 behavior.debounce.busySendMode) ——
          //   排队(默认/现状) vs 插话。插话 = 消息**照样先聚合**(静默秒数/条数上限都不变),
          //   但不等这轮回合结束 —— 聚合好就经 agent.inject 塞进当前回合的**下一个轮次边界**
          //   (宿主 send(msg,'next-step',wakeup:false): 不唤醒、不拆 tool_calls), 她本轮就能读到。
          //   即宿主「繁忙时的发送行为 → 插话发送」的插件版。
          //   ⚠️ 语义边界: 若她这一步是纯文字收尾(后面没有 step), 注入会留在队列里等下次唤醒才被消费,
          //      效果等同排队 —— 这是宿主 inject 的固有语义, 不是 bug。
          //   ⚠️ 插话是"即时补料"不是"派发回复": 不唤醒 ⇒ 不消耗群冷却, 也不在这里走冷却判断。
          // ★ 2026-12-18：扩展可按会话覆盖（caps.setBusySendMode）—— 单会话覆盖 > 设置页全局 > 默认 queue
          // ★ 2026-12-18（PR #155 复审 Minor #4）：全静默窗口（allSilentOnly）在回合进行中不再绕过 busyRec.turnActive，
          //   也不走 interject，而是安静留在防抖窗口里等 turn/end 后再落盘，避免打断专注回合或提前暴露给当前回合。
          const busyScopeForMode: 'group' | 'c2c' = fKind === 'group' ? 'group' : 'c2c';
          const modeOverride = typeof (manager as { getBusySendModeOverride?: unknown }).getBusySendModeOverride === 'function'
            ? (manager as { getBusySendModeOverride: (sc: string, p: string) => { mode?: string } | undefined })
              .getBusySendModeOverride(busyScopeForMode, recPeer)
            : undefined;
          const effBusyMode = modeOverride?.mode === 'interject' || modeOverride?.mode === 'queue'
            ? modeOverride.mode
            : busySendModeOf(config);
          const isBusyRecRetired = typeof (manager as { isSessionRetired?: (sid?: string) => boolean }).isSessionRetired === 'function'
            && (manager as { isSessionRetired: (sid?: string) => boolean }).isSessionRetired(String((busyRec as { sessionId?: string }).sessionId ?? ''));
          if (effBusyMode === 'interject' && !allSilentOnly && !w.silentRequeued && !peerFlushTail.has(key) && !isBusyRecRetired) {
            // ★ 2026-12-18 主人定：主人在场不限制插话 —— 面板租约回合也不再把含群友消息的批次挡在插话之外
            //   （群友消息不升级回合归属，见下方「仅主人发言才升级 turnSenderId」）。
            const _aggCfg = (config as { imageAggregate?: { enabled?: boolean; max?: number } }).imageAggregate;
            if (interjectBatch(busyRec as InterjectTarget, pre, logger, w.quoteByMsg, (() => { try { return stickerDirOf(config); } catch { return ''; } })(), {
              enabled: _aggCfg?.enabled === true,
              max: typeof _aggCfg?.max === 'number' ? _aggCfg.max : 4,
              dataRoot: dataRootOf(config),
            }, {
              rules: (config as { injectRules?: unknown }).injectRules,
              imageHint: (config as { imageHint?: boolean }).imageHint !== false,
            }, w.nameLookup)) {
              // ★ 2026-12-06（主人定 + CodeRabbit 第八轮 Minor）：防抖直注成功时与 inbound.ts 共用同一授权口径——
              //   仅当本批成功进入当前回合的消息里存在白名单主人发言时，升级当前回合归属为该主人；
              //   非主人消息绝不升级。
              try {
                const owners = Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin!.owners!.map(String) : [];
                if (owners.length > 0) {
                  for (let i = pre.length - 1; i >= 0; i -= 1) {
                    const sid = String(pre[i]?.msg?.senderId ?? '');
                    if (sid && owners.includes(sid)) {
                      (busyRec as { turnSenderId?: string }).turnSenderId = sid;
                      break;
                    }
                  }
                }
              } catch { /* ignore */ }
              clearTimer(w);
              settleClaims(pre, 'commit');
              windows.delete(key);
              // 与正常派发同款: 清群历史缓存 —— 免得这批消息这轮插过、下轮又被当 [历史] 打包一遍
              if (fKind === 'group') {
                try {
                  clearGroupHistory(config.appId, String(f0.msg.groupOpenid ?? f0.msg.senderId ?? ''));
                } catch { /* ignore */ }
              }
              logger.debug(`[debounce] 插话成功(回合中, 不等 turn/end) key=${key} n=${pre.length}`);
              dbg(`flush 插话 inject(回合中) key=${key} n=${pre.length}`);
              return; // 已插进当前回合, 窗口清空
            }
            dbg(`flush 插话不可用(无 inject 能力) → 回落排队 key=${key} n=${pre.length}`);
          }
          // 回合忙：本来"一直等到 turn/end"。2026-09-15 起加**超时兜底** ——
          //   卡死的回合会把该会话的消息通道永久堵住（主人实测"发完语音后消息全不进"），
          //   超过 BUSY_MAX_WAIT_MS 就强制放行（warn 留痕），宁可挤一点也不能哑掉。
          const since = w.busySince ?? (w.busySince = Date.now());
          const waitedMs = Date.now() - since;
          // ★ 2026-12-18（PR #155 复审 Major）：全静默窗口（allSilentOnly）即使超过 3 分钟也不走强制放行，
          //   避免把静默消息通过 handleInbound 的 agent.inject 塞进仍在正常运行的长工具回合（真正卡死回合由 20 分钟 healStuckTurn 自愈）。
          if (allSilentOnly || waitedMs < BUSY_MAX_WAIT_MS) {
            w.turnDeferred = true; // 本次窗口因回合忙被 defer → 派发时带系统时间提示
            clearTimer(w);
            w.timer = setTimeout(() => void flush(key, w), 800); // 回合中: 800ms 后重查(等到回合结束或超时)
            w.timer.unref?.();
            dbg(`flush 回合忙 defer(等 turn/end, 已等 ${Math.round(waitedMs / 1000)}s${allSilentOnly ? ' silentOnly' : ''}) key=${key} n=${pre.length}`);
            return; // 窗口保留, 不派发
          }
          logger.warn(
            `[debounce] 回合忙等超时(${Math.round(waitedMs / 1000)}s ≥ ${BUSY_MAX_WAIT_MS / 1000}s) → 强制放行 ` +
            `key=${key} n=${pre.length}（该会话的回合疑似卡死，消息不能一直堵着）`,
          );
          w.busySince = undefined; // 放行后复位，下一轮重新计时
          // 不 return —— 落到下面照常走冷却/派发链
        } else {
          w.busySince = undefined; // 回合已结束 → 复位计时
        }
      }
    }

    if (fKind === 'group' && !hasMention && !hasForceWake && !allSilentOnly) {
      // 群普通消息: 距上次普通派发不足 freeIntervalSec → 冷却中, 窗口保留继续攒
      // （★ 被入站扩展 forceWake 的批次不走这里：定义就是"跳过冷却到没到"；话题线程继承父群冷却键）
      const gid = String(f0.msg.groupOpenid ?? f0.msg.senderId ?? '');
      const f0Thread = f0.msg as { isThread?: boolean; parentPeerId?: string };
      const groupCooldownKey = (f0Thread.isThread === true && typeof f0Thread.parentPeerId === 'string' && f0Thread.parentPeerId.trim())
        ? f0Thread.parentPeerId.trim()
        : gid;
      const freeSec = Math.max(0, num((config.behavior as { freeIntervalSec?: unknown })?.freeIntervalSec, 0));
      if (groupCooldownKey && freeSec > 0) {
        const nowMs = Date.now();
        const lastAt = cooldownAt.get(groupCooldownKey) ?? 0;
        const passedMs = nowMs - lastAt;
        if (passedMs < freeSec * 1000) {
          clearTimer(w);
          const retryMs = Math.max(500, freeSec * 1000 - passedMs);
          w.timer = setTimeout(() => void flush(key, w), retryMs);
          w.timer.unref?.();
          dbg(`flush 冷却中 defer ${Math.round(retryMs / 1000)}s key=${key} cdKey=${groupCooldownKey} n=${pre.length}`);
          return; // 窗口保留, 不派发
        }
      }
    }
    // 私聊冷却：启用 directIntervalSec 时，防抖 flush 同样遵守私聊冷却间隔（共用 cooldownAt['c2c:<peerId>']）
    if (fKind === 'c2c' && !hasForceWake && !allSilentOnly) {
      const c2cPeer = peerOfMessage(f0.msg as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string }).peerId;
      const directSec = Math.max(0, num((config.behavior as { directIntervalSec?: unknown })?.directIntervalSec, 0));
      if (c2cPeer && directSec > 0) {
        const nowMs = Date.now();
        const lastAt = cooldownAt.get(`c2c:${c2cPeer}`) ?? 0;
        const passedMs = nowMs - lastAt;
        if (passedMs < directSec * 1000) {
          clearTimer(w);
          const retryMs = Math.max(500, directSec * 1000 - passedMs);
          w.timer = setTimeout(() => void flush(key, w), retryMs);
          w.timer.unref?.();
          dbg(`flush 私聊冷却 defer ${Math.round(retryMs / 1000)}s key=${key} n=${pre.length}`);
          return;
        }
      }
    }
    clearTimer(w);
    windows.delete(key);
    const entries = w.entries;
    if (entries.length === 0) return;

    // QQ 官方推送可能乱序: 派发前统一按服务器时间戳升序排(旧→新)
    entries.sort((a, b) => a.ts - b.ts);

    // 触发消息形状(仅取 kind/gid 参考; 真正的 current 在群分支按时间序从 merged 里取)
    const trigger = entries[entries.length - 1];
    if (!trigger) return;
    const kind = String(trigger.msg.kind ?? '');
    const silentOnlyReason = allSilentOnly
      ? [...entries].reverse().find((e) => typeof e.silentOnlyReason === 'string' && e.silentOnlyReason)?.silentOnlyReason
      : undefined;
    dbg(`flush key=${key} n=${entries.length} sorted-order=[${entries.map(e => JSON.stringify(String(e.msg.content ?? '').slice(0, 24))).join(',')}] hasMention=${hasMention}`);

    const genAtFlush = peerResetGen.get(key) ?? 0;
    const flushScope: 'group' | 'c2c' = kind === 'group' ? 'group' : 'c2c';
    const flushPeerId = peerOfMessage(trigger.msg as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string }).peerId;
    const lifecycleGenAtFlush = typeof (manager as { getLifecycleGen?: (s: 'group' | 'c2c', p: string) => number }).getLifecycleGen === 'function'
      ? (manager as { getLifecycleGen: (s: 'group' | 'c2c', p: string) => number }).getLifecycleGen(flushScope, flushPeerId)
      : undefined;
    const isFlushStale = (): boolean => {
      if (disposed || (peerResetGen.get(key) ?? 0) !== genAtFlush) return true;
      if (lifecycleGenAtFlush !== undefined && typeof (manager as { isSessionCurrent?: (s: 'group' | 'c2c', p: string, g: number) => boolean }).isSessionCurrent === 'function') {
        if (!(manager as { isSessionCurrent: (s: 'group' | 'c2c', p: string, g: number) => boolean }).isSessionCurrent(flushScope, flushPeerId, lifecycleGenAtFlush)) {
          return true;
        }
      }
      return false;
    };
    await runPeerFlushSerial(key, async () => {
      let claimsHandled = false;
      try {
      if (isFlushStale()) return;
      // ★ 2026-12-18（PR #155 复审）：全静默批次在取得执行权后、以及慢速附件下载完成后都复查回合忙态，
      //   若期间前序批次或 Web 直发启动了回合（turnActive / turnDispatched），将静默批次重新放回队头等待回合结束，
      //   严守 queue 专注模式语义，不提前通过 agent.inject 泄露给正在运行的回合。
      const flushPreDownloaded = w.preDownloadedByUrl ? new Map(w.preDownloadedByUrl) : new Map<string, DownloadedFile>();
      const isOfficialIm = (config as { transport?: string }).transport === 'official-im'
        || Boolean((trigger.msg as { platformRef?: unknown }).platformRef);
      const downloadWithCache = async (atts: RawAttachment[], msgId: string): Promise<DownloadedFile[]> => {
        const reused: DownloadedFile[] = [];
        const need: RawAttachment[] = [];
        for (const a of atts) {
          const cached = a.url ? flushPreDownloaded.get(a.url) : undefined;
          if (cached && cached.downloaded !== false && cached.localPath && existsSync(cached.localPath)) {
            reused.push(cached);
          } else if (a.url && !isOfficialIm && /^https?:\/\//i.test(String(a.url).trim())) {
            // 官方 IM 媒体严格收敛在连接器 im.media.readFile，防抖补拉绝不直连外部 HTTPS URL（防 SSRF）
            need.push(a);
          }
        }
        if (need.length > 0) {
          try {
            const fresh = await downloadFileAttachments(need, dataRootOf(config), msgId, logger);
            for (const item of fresh) {
              if (item.downloaded !== false && item.url && item.localPath) {
                flushPreDownloaded.set(item.url, item);
              }
            }
            return [...reused, ...fresh];
          } catch (err) {
            logger.warn(`[debounce] 文件附件下载失败（保留 ${reused.length} 个已缓存文件）: ${err instanceof Error ? err.message : String(err)}`);
            return reused;
          }
        }
        return reused;
      };
      const requeueSilentIfBusy = (): boolean => {
        if (!allSilentOnly) return false;
        const recScope: 'group' | 'c2c' = kind === 'group' ? 'group' : 'c2c';
        const recPeer2 = peerOfMessage(trigger.msg as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string }).peerId;
        if (!recPeer2) return false;
        const busyNow = manager.findByPeer(recScope, recPeer2);
        if (busyNow) healStuckTurn(busyNow);
        if (busyNow?.turnActive !== true && busyNow?.turnDispatched !== true) return false;
        let targetW = windows.get(key);
        if (!targetW) {
          targetW = {
            entries: [...entries],
            timer: null,
            quote: w.quote,
            quoteByMsg: w.quoteByMsg,
            turnDeferred: true,
            busySince: w.busySince ?? Date.now(),
            silentRequeued: true,
            ...(w.nameLookup ? { nameLookup: w.nameLookup } : {}),
            ...(flushPreDownloaded.size > 0 ? { preDownloadedByUrl: new Map(flushPreDownloaded) } : {}),
          };
          windows.set(key, targetW);
        } else {
          targetW.entries = [...entries, ...targetW.entries];
          targetW.turnDeferred = true;
          targetW.silentRequeued = true;
          if (w.nameLookup && !targetW.nameLookup) targetW.nameLookup = w.nameLookup;
          if (flushPreDownloaded.size > 0) {
            if (!targetW.preDownloadedByUrl) targetW.preDownloadedByUrl = new Map();
            for (const [u, f] of flushPreDownloaded) if (!targetW.preDownloadedByUrl.has(u)) targetW.preDownloadedByUrl.set(u, f);
          }
          if (w.quoteByMsg) {
            if (!targetW.quoteByMsg) targetW.quoteByMsg = new Map();
            for (const [k2, v2] of w.quoteByMsg) if (!targetW.quoteByMsg.has(k2)) targetW.quoteByMsg.set(k2, v2);
          }
          // 按合并后的消息时间序选取最新相关消息的引用，避免保留较早批次的旧引用
          let latestQuote: unknown;
          let latestQuoteTs = -1;
          if (targetW.quoteByMsg && targetW.quoteByMsg.size > 0) {
            for (const ent of targetW.entries) {
              const mid = String((ent.msg as { messageId?: string } | undefined)?.messageId ?? '');
              if (!mid || !targetW.quoteByMsg.has(mid)) continue;
              if (ent.ts >= latestQuoteTs) {
                latestQuoteTs = ent.ts;
                latestQuote = targetW.quoteByMsg.get(mid);
              }
            }
          }
          if (latestQuote !== undefined) targetW.quote = latestQuote;
          else if (w.quote !== undefined) {
            const wMaxTs = entries.reduce((m, e) => (e.ts > m ? e.ts : m), -1);
            const tMaxTs = targetW.entries.reduce((m, e) => (e.ts > m ? e.ts : m), -1);
            if (!targetW.quote || wMaxTs >= tMaxTs) targetW.quote = w.quote;
          }
        }
        clearTimer(targetW);
        targetW.timer = setTimeout(() => void flush(key, targetW!), 800);
        targetW.timer.unref?.();
        claimsHandled = true;
        return true;
      };
      if (requeueSilentIfBusy()) return;
      // ★ 2026-12-18（PR #155 复审 Minor）：若同 peer 前序静默文件批次因忙回合已重排队（silentRequeued），
      //   当前排在 peerFlushTail 后的普通批次不得越过它抢先派发 —— 按序追加到同一窗口尾部，等回合结束后合并按序派发。
      const pendingSilentW = windows.get(key);
      if (!allSilentOnly && pendingSilentW?.silentRequeued === true) {
        pendingSilentW.entries = [...pendingSilentW.entries, ...entries];
        pendingSilentW.turnDeferred = true;
        if (w.quoteByMsg) {
          if (!pendingSilentW.quoteByMsg) pendingSilentW.quoteByMsg = new Map();
          for (const [k2, v2] of w.quoteByMsg) pendingSilentW.quoteByMsg.set(k2, v2);
        }
        if (w.quote !== undefined) pendingSilentW.quote = w.quote;
        clearTimer(pendingSilentW);
        pendingSilentW.timer = setTimeout(() => void flush(key, pendingSilentW), 800);
        pendingSilentW.timer.unref?.();
        claimsHandled = true;
        return;
      }
      try {
        if (kind === 'group') {
          const gid = String(trigger.msg.groupOpenid ?? trigger.msg.senderId ?? '');
          if (!gid) return;
          let storeHist: HistoryEntry[] = [];
          try {
            storeHist = await getHistoryStore(config.appId).list(historyGroupKey(config.appId, gid), num(config.historyLimit, 20));
          } catch (err) {
            logger.warn?.(`[debounce] 拉群历史失败: ${err instanceof Error ? err.message : String(err)}`);
          }
          // ★★ 4.2：**await 之后必须复查**
          if (disposed) return;
          dbg(`  store-raw=[${storeHist.map(h => JSON.stringify(String(h.content).slice(0, 24))).join(',')}]`);

          const merged: MergedWindowItem[] = mergeWindowWithStore(storeHist, entries);
          const lastEntry = entries[entries.length - 1];
          const lastMid = String((lastEntry?.msg as { messageId?: string } | undefined)?.messageId ?? '');
          const cur = (lastMid ? merged.find((m) => String(m.messageId) === lastMid) : undefined) ?? merged[merged.length - 1];
          if (!cur) return;

          const hist: Array<HistoryEntry & { mentioned?: boolean; me?: boolean; isBot?: boolean }> = merged
            .filter(m => m !== cur)
            .map(m => {
              const baseContent = m.content != null
                ? m.content
                : resolveMentionNames(
                  replaceBotMention(
                    String(m.msg?.content ?? ''),
                    Array.isArray(m.msg?.mentions) ? (m.msg.mentions as MentionLike[]) : undefined,
                    m.wasMentioned,
                  ),
                  stickerDirOf(config),
                  gid,
                  w.nameLookup,
                );
              return {
                senderId: m.senderId ?? '',
                senderName: m.senderName,
                content: m.wasMentioned ? `${baseContent} (@you)` : baseContent,
                timestamp: m.ts,
                messageId: m.messageId,
                ...(m.wasMentioned ? { mentioned: true } : {}),
                ...(m.me ? { me: true } : {}),
                ...(m.isBot ? { isBot: true } : {}),
              };
            });

          const curMsg: Record<string, unknown> = cur.msg ?? {
            ...(entries[entries.length - 1] ?? trigger).msg,
            messageId: cur.messageId,
            content: cur.content ?? '',
            senderId: cur.senderId,
            senderName: cur.senderName,
            timestamp: new Date(cur.ts).toISOString(),
          };
          // ★ 2026-12-18（PR #155 复审 Major）：收集本批快照实际消费的 messageId，
          //   交给 handleInbound 按 ID 精确清理历史，保留下载等待期间新到达的群消息。
          const consumedIds = new Set<string>();
          for (const h of storeHist) { const id = String(h.messageId ?? '').trim(); if (id) consumedIds.add(id); }
          for (const e of entries) { const id = String(e.msg.messageId ?? '').trim(); if (id) consumedIds.add(id); }
          const state: Record<string, unknown> = {
            history: hist,
            aggregated: w.turnDeferred === true,
            ...(consumedIds.size > 0 ? { qqConsumedHistoryIds: [...consumedIds] } : {}),
            ...(w.nameLookup ? { nameLookup: w.nameLookup } : {}),
          };
          const curQuote = lastMid && w.quoteByMsg ? w.quoteByMsg.get(lastMid) : undefined;
          if (curQuote) state.quote = curQuote;
          else if (w.quote) state.quote = w.quote;
          if (cur.wasMentioned) {
            state.mention = { wasMentioned: true };
          } else {
            state.batchDispatch = true;
          }
          if (hasMention) state.qqBatchHasMention = true;
          if (hasForceWake) state.qqInboundForceWake = true;
          if (allSilentOnly) {
            state.qqInboundSilentOnly = true;
            if (silentOnlyReason) state.qqInboundSilentOnlyReason = silentOnlyReason;
          }
          dbg(`  merged-order=[${merged.map(m => JSON.stringify(String(m.content ?? m.msg?.content ?? '').slice(0, 16))).join(',')}] cur=${JSON.stringify(String(cur.content ?? cur.msg?.content ?? '').slice(0, 16))} hasMention=${hasMention}`);
          const trigThread = trigger.msg as { isThread?: boolean; parentPeerId?: string };
          const groupCooldownKey = (trigThread.isThread === true && typeof trigThread.parentPeerId === 'string' && trigThread.parentPeerId.trim())
            ? trigThread.parentPeerId.trim()
            : gid;
          if (!hasMention && !allSilentOnly && groupCooldownKey) {
            // 取得串行执行权后复查共享冷却（与私聊分支一致），防止兄弟话题同毫秒排队越过父群 freeIntervalSec
            const freeSecFlush = Math.max(0, num((config.behavior as { freeIntervalSec?: unknown })?.freeIntervalSec, 0));
            if (!hasForceWake && freeSecFlush > 0) {
              const nowMs = Date.now();
              const lastAt = cooldownAt.get(groupCooldownKey) ?? 0;
              const passedMs = nowMs - lastAt;
              if (lastAt > 0 && passedMs < freeSecFlush * 1000) {
                const retryMs = Math.max(500, freeSecFlush * 1000 - passedMs);
                let targetW = windows.get(key);
                if (!targetW) {
                  targetW = {
                    entries: [...entries],
                    timer: null,
                    quote: w.quote,
                    quoteByMsg: w.quoteByMsg,
                    turnDeferred: w.turnDeferred,
                    ...(w.nameLookup ? { nameLookup: w.nameLookup } : {}),
                    ...(flushPreDownloaded.size > 0 ? { preDownloadedByUrl: new Map(flushPreDownloaded) } : {}),
                  };
                  windows.set(key, targetW);
                } else {
                  targetW.entries = [...entries, ...targetW.entries];
                  if (w.nameLookup && !targetW.nameLookup) targetW.nameLookup = w.nameLookup;
                  if (flushPreDownloaded.size > 0) {
                    if (!targetW.preDownloadedByUrl) targetW.preDownloadedByUrl = new Map();
                    for (const [u, f] of flushPreDownloaded) if (!targetW.preDownloadedByUrl.has(u)) targetW.preDownloadedByUrl.set(u, f);
                  }
                }
                clearTimer(targetW);
                targetW.timer = setTimeout(() => void flush(key, targetW!), retryMs);
                targetW.timer.unref?.();
                dbg(`flush 串行区复查父群冷却 defer ${Math.round(retryMs / 1000)}s key=${key} cdKey=${groupCooldownKey} n=${entries.length}`);
                claimsHandled = true;
                return;
              }
            }
            state.qqCooldownRollback = reserveCooldownSlot(cooldownAt, groupCooldownKey);
          }
          // ★ 2026-12-18（PR #155 复审）：按窗口各条消息的结构化附件逐条下载 file 附件（含早于 curMsg 的文件），
          //   不从历史正文抽 URL；当前消息的下载挂到 state.downloadedFiles，更早条目的已落盘路径按精确原 URL 关联回对应历史行；
          //   下载无论成败均复查 disposed。
          const curMidStr = String(curMsg.messageId ?? '');
          const entryFileJobs: Array<{ mid: string; isCur: boolean; atts: RawAttachment[] }> = [];
          for (const e of entries) {
            const atts = Array.isArray((e.msg as { attachments?: unknown[] }).attachments)
              ? ((e.msg as { attachments: RawAttachment[] }).attachments).filter((a) => a && a.url && (a.content_type === 'file' || flushPreDownloaded.has(a.url)))
              : [];
            if (atts.length === 0) continue;
            const emid = String(e.msg.messageId ?? '');
            const isCur = e.msg === curMsg || (curMidStr !== '' && emid === curMidStr);
            entryFileJobs.push({ mid: emid, isCur, atts });
          }
          if (entryFileJobs.length > 0) {
            const curDownloads: unknown[] = [];
            for (const job of entryFileJobs) {
              try {
                const dl = await downloadWithCache(job.atts, job.mid || 'unknown');
                if (disposed) return;
                if (job.isCur) {
                  curDownloads.push(...dl);
                } else if (job.mid && dl.length > 0) {
                  const targetHist = hist.find((h) => String(h.messageId ?? '') === job.mid);
                  if (targetHist && typeof targetHist.content === 'string') {
                    for (const item of dl) {
                      if (item.downloaded !== false && item.url && item.displayPath) {
                        targetHist.content = targetHist.content.includes(item.url)
                          ? targetHist.content.replace(item.url, item.displayPath)
                          : `${targetHist.content} [文件已下载: ${item.displayPath}]`;
                      }
                    }
                  }
                }
              } catch (err) {
                logger.warn(`[debounce] 群聊文件附件下载失败: ${err instanceof Error ? err.message : String(err)}`);
                if (disposed) return;
              }
            }
            if (disposed) return;
            if (curDownloads.length > 0) state.downloadedFiles = curDownloads;
          }
          if (isFlushStale()) {
            // 丢弃过期群批次前撤销本批提前占用的冷却，避免未派发批次白白消耗 freeIntervalSec
            try {
              const rb = state.qqCooldownRollback as { restore?: () => void } | undefined;
              rb?.restore?.();
              state.qqCooldownRollback = undefined;
            } catch { /* ignore */ }
            return;
          }
          if (requeueSilentIfBusy()) return;
          logger.debug(`[debounce] flush(group ${gid}) 窗口${entries.length}条/store${storeHist.length}条 → handleInbound`);
          await handleInbound(curMsg, manager, config, logger, state);
          if ((state as { __ingressRetryableFailure?: boolean }).__ingressRetryableFailure === true) {
            settleClaims(entries, 'release');
          } else {
            settleClaims(entries, 'commit');
          }
          claimsHandled = true;
        } else {
          // 私聊: 无群历史缓冲, 窗口自缓冲 → 文本按序拼接 + 合并附件成一条合成消息（含戳一戳混合批保护）
          const { merged, allAtts, base } = mergeC2cDebounceEntries(entries, trigger.msg);
          // ★ 2026-12-18（PR #155 复审）：按窗口内实际存在需下载的 file 附件决定是否下载（覆盖全静默与「静默发文件 + 同窗关闭开关发说明」混合批次），
          //   下载无论成败均复查 disposed。
          let downloadedFiles: unknown[] | undefined;
          const c2cFileAtts = (allAtts as RawAttachment[]).filter((a) => a && a.url && (a.content_type === 'file' || flushPreDownloaded.has(a.url)));
          if (c2cFileAtts.length > 0) {
            try {
              const dl = await downloadWithCache(c2cFileAtts, String(base.messageId ?? 'unknown'));
              if (dl.length > 0) downloadedFiles = dl;
            } catch (err) {
              logger.warn(`[debounce] 私聊文件附件下载失败: ${err instanceof Error ? err.message : String(err)}`);
            }
            if (disposed) return;
          }
          if (isFlushStale()) return;
          if (requeueSilentIfBusy()) return;
          const c2cQuote = ((): unknown => {
            if (w.quoteByMsg && w.quoteByMsg.size > 0) {
              for (let i = entries.length - 1; i >= 0; i -= 1) {
                const mid = String((entries[i]?.msg as { messageId?: string } | undefined)?.messageId ?? '');
                if (mid && w.quoteByMsg.has(mid)) return w.quoteByMsg.get(mid);
              }
            }
            return w.quote;
          })();
          let c2cCooldownRollback: { prev: number | undefined; restore: () => void } | undefined;
          const directSecFlush = Math.max(0, num((config.behavior as { directIntervalSec?: unknown })?.directIntervalSec, 0));
          if (directSecFlush > 0 && !hasForceWake && !allSilentOnly) {
            const c2cPeerId = peerOfMessage(base as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string }).peerId;
            if (c2cPeerId) {
              const c2cKey = `c2c:${c2cPeerId}`;
              const prev = cooldownAt.get(c2cKey);
              const nowMs = Date.now();
              const passedMs = nowMs - (prev ?? 0);
              // 在串行临界区内复核私聊冷却，避免前一批下载文件期间第二批绕过 directIntervalSec
              if (prev !== undefined && passedMs < directSecFlush * 1000) {
                const retryMs = Math.max(500, directSecFlush * 1000 - passedMs);
                let targetW = windows.get(key);
                if (!targetW) {
                  targetW = {
                    entries: [...entries],
                    timer: null,
                    quote: w.quote,
                    quoteByMsg: w.quoteByMsg,
                    turnDeferred: w.turnDeferred,
                    ...(w.nameLookup ? { nameLookup: w.nameLookup } : {}),
                    ...(flushPreDownloaded.size > 0 ? { preDownloadedByUrl: new Map(flushPreDownloaded) } : {}),
                  };
                  windows.set(key, targetW);
                } else {
                  targetW.entries = [...entries, ...targetW.entries];
                  if (w.nameLookup && !targetW.nameLookup) targetW.nameLookup = w.nameLookup;
                  if (flushPreDownloaded.size > 0) {
                    if (!targetW.preDownloadedByUrl) targetW.preDownloadedByUrl = new Map();
                    for (const [u, f] of flushPreDownloaded) if (!targetW.preDownloadedByUrl.has(u)) targetW.preDownloadedByUrl.set(u, f);
                  }
                }
                clearTimer(targetW);
                targetW.timer = setTimeout(() => void flush(key, targetW!), retryMs);
                targetW.timer.unref?.();
                claimsHandled = true;
                return;
              }
              c2cCooldownRollback = reserveCooldownSlot(cooldownAt, c2cKey, nowMs);
            }
          }
          logger.debug(`[debounce] flush(c2c ${String(base.senderId ?? '')}) ${entries.length}条 → handleInbound`);
          const c2cState: Record<string, unknown> = {
            aggregated: w.turnDeferred === true,
            ...(c2cQuote ? { quote: c2cQuote } : {}),
            ...(downloadedFiles ? { downloadedFiles } : {}),
            ...(c2cCooldownRollback ? { qqCooldownRollback: c2cCooldownRollback } : {}),
            ...(hasForceWake ? { qqInboundForceWake: true } : {}),
            ...(allSilentOnly ? { qqInboundSilentOnly: true } : {}),
            ...(silentOnlyReason ? { qqInboundSilentOnlyReason: silentOnlyReason } : {}),
            ...(w.nameLookup ? { nameLookup: w.nameLookup } : {}),
          };
          await handleInbound(merged, manager, config, logger, c2cState);
          if (c2cState.__ingressRetryableFailure === true) {
            settleClaims(entries, 'release');
          } else {
            settleClaims(entries, 'commit');
          }
          claimsHandled = true;
        }
      } catch (err) {
        logger.error(`[debounce] flush 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      } finally {
        if (!claimsHandled) settleClaims(entries, 'release');
      }
    });
  }

  // 注册"合成消息入窗"能力(2026-09-12): 与真人消息同一窗口, 自动参与聚合/冷却/回合忙 defer
  // ★ 4.2：具名引用，便于清理时按引用从 INJECTORS 摘掉
  const injectFn: InjectFn = (scope, peerId, text, opts, owner) => {
    // ★ 4.2：已清理就拒绝注入（否则热重建后旧实例还会往旧 manager 塞消息）
    if (disposed) return false;
    // ⚠️ 多实例同进程共享本模块(INJECTORS 是模块级) → **只接自己那实例的请求**,
    //    否则会把 A 实例的群消息塞进 B 实例的窗口 → 会话会建到 B 的**工作区**(2026-09-12 实测踩到)。
    if (owner !== undefined && owner !== manager) return false;
    const c = cfg();
    const silenceMs = Math.max(0, num(c.silenceSec, DEFAULTS.silenceSec)) * 1000;
    const key = `${scope}:${peerId}`;
    const fake: Record<string, unknown> = {
      kind: scope,
      ...(scope === 'c2c' ? { peerId } : {}),
      senderId: opts?.senderId || '', // 留空: 历史行渲染成 [资源助手] xxx, 不带难看的 (system)
      senderName: opts?.senderName || '资源助手',
      content: text,
      messageId: '',
      timestamp: new Date().toISOString(),
      groupOpenid: scope === 'group' ? peerId : undefined,
      msgType: 0,
    };
    // ★ 2026-12-18：显式要求合成消息「即时插话」（opts.interject === true）
    //   返回值语义：true = 已受理并启动异步即时插话；false = 参数/主人白名单/实例归属校验未通过。
    //   跳过防抖静默与 queue 排队：优先走 manager.interjectToPeer（steer → 忙时 inject → followup），
    //   支持通过 `opts.asOwner` / `opts.ownerOpenid` 按本实例主人白名单赋予主人身份。
    if (opts?.interject === true) {
      const rawText = String(text ?? '').trim();
      if (!rawText) return false;
      const mgrAny = manager as unknown as {
        getOwners?: () => string[];
        getOrCreate?: (sc: 'group' | 'c2c', p: string, sender: string, target: { scope: 'group' | 'c2c'; targetId: string }) => Promise<unknown>;
        interjectToPeer?: (sc: 'group' | 'c2c', p: string, txt: string, src?: string, iOpts?: { asOwner?: boolean; ownerOpenid?: string }) => Promise<boolean>;
      };
      const interjectOpts = opts.asOwner === true
        ? { asOwner: true as const, ...(opts.ownerOpenid !== undefined ? { ownerOpenid: opts.ownerOpenid } : {}) }
        : undefined;
      if (interjectOpts) {
        const liveOwners = typeof mgrAny.getOwners === 'function' ? mgrAny.getOwners() : config.groupAdmin?.owners;
        const ownerCheck = resolveInterjectOwner(liveOwners, interjectOpts);
        if (!ownerCheck.ok) {
          logger.warn?.(`[debounce] 合成消息插话被拒: ${ownerCheck.reason}`);
          return false;
        }
      }
      const senderTag = opts.senderName ? `[${opts.senderName}] ` : '';
      const interjectBody = `${senderTag}${rawText}`.trim();
      const recNow = manager.findByPeer(scope, peerId);
      if (recNow) {
        if (healStuckTurn(recNow)) {
          try { console.warn('[debounce] 卡死回合标记已自愈 peer=' + peerId + '（turn/end 丢失？）'); } catch { /* ignore */ }
        }
        if (typeof mgrAny.interjectToPeer === 'function') {
          void mgrAny.interjectToPeer(scope, peerId, interjectBody, 'user', interjectOpts).then((ok) => {
            if (!ok) logger.warn?.(`[debounce] 合成消息插话最终未投递 (${key})`);
          }).catch((err) => {
            logger.warn?.(`[debounce] 合成消息插话失败: ${err instanceof Error ? err.message : String(err)}`);
          });
          dbg(`inject(interject) ${key} asOwner=${opts.asOwner === true} text=${JSON.stringify(interjectBody.slice(0, 30))}`);
          logger.debug(`[debounce] 合成消息即时插话 ${key}: ${interjectBody.slice(0, 40)}`);
          return true;
        }
      } else if (typeof mgrAny.getOrCreate === 'function' && typeof mgrAny.interjectToPeer === 'function') {
        void (async () => {
          try {
            await mgrAny.getOrCreate!(scope, peerId, opts.senderId || peerId, { scope, targetId: peerId });
            if (disposed) return;
            const ok = await mgrAny.interjectToPeer!(scope, peerId, interjectBody, 'user', interjectOpts);
            if (!ok) logger.warn?.(`[debounce] 合成消息重建后插话最终未投递 (${key})`);
          } catch (err) {
            logger.warn?.(`[debounce] 合成消息重建并插话失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        dbg(`inject(interject:create) ${key} asOwner=${opts.asOwner === true} text=${JSON.stringify(interjectBody.slice(0, 30))}`);
        return true;
      }
      if (interjectOpts) {
        logger.warn?.('[debounce] 当前 manager 不支持 interjectToPeer，拒绝降级丢弃 asOwner');
        return false;
      }
      void handleInbound(fake as never, manager, config, logger, { mention: { wasMentioned: true } } as never);
      logger.debug(`[debounce] 合成消息(interject 无活跃记录) → handleInbound: ${rawText.slice(0, 40)}`);
      return true;
    }
    if (c.enabled && silenceMs > 0) {
      // 聚合启用 → 塞进同一窗口(标 wasMentioned 以绕过"无@冷却"推迟, 保证这批能派发)
      let w = windows.get(key);
      if (!w) { w = { entries: [], timer: null }; windows.set(key, w); }
      const ts = Date.now();
      w.entries.push({ msg: fake, wasMentioned: opts?.wasMentioned !== false, ts });
      clearTimer(w);
      w.timer = setTimeout(() => void flush(key, w as DebounceWindow), silenceMs);
      w.timer.unref?.();
      dbg(`inject ${key} n=${w.entries.length} text=${JSON.stringify(text.slice(0, 30))}`);
      logger.debug(`[debounce] 合成消息入窗 ${key}(窗口${w.entries.length}条): ${text.slice(0, 40)}`);
      return true;
    }
    // 聚合未启用 → 退化: 立即唤醒一轮(不再聚合)
    void handleInbound(fake as never, manager, config, logger, { mention: { wasMentioned: true } } as never);
    logger.debug(`[debounce] 合成消息(聚合未启用) → handleInbound 立即唤醒: ${text.slice(0, 40)}`);
    return true;
  };
  INJECTORS.push(injectFn);

  // ★★ 4.2（**必须在 return 之前登记** —— 第一版写在了 return 之后，是死代码）：
  //   把清理函数交给调用方（网关 dispose 时调用）。只摘自己：
  //   `cooldownAt` 是调用方共享的、`abortedAt` 是模块级多实例共用的，都不动。
  onDispose?.(() => {
    if (disposed) return;
    disposed = true;
    // ① 按**引用**从模块级 INJECTORS 摘掉本实例的注入器（不摘的话热重建会越叠越多）
    try {
      const i = INJECTORS.indexOf(injectFn);
      if (i >= 0) INJECTORS.splice(i, 1);
    } catch { /* ignore */ }
    // ② 清掉所有窗口的 timer（`unref` 只保证不吊住进程，到期照样会调旧 flush）
    try { offPeerReset(); } catch { /* ignore */ }
    try {
      for (const w of windows.values()) {
        clearTimer(w);
        settleClaims(w.entries, 'release');
      }
      windows.clear();
    } catch { /* ignore */ }
  });

  const isSelfSlashCmd = (ctx: MiddlewareContext, m: Record<string, unknown>): boolean => {
    const st = ctx.state as {
      mention?: { wasMentioned?: boolean };
      commandMentionsSelf?: boolean;
      botHints?: readonly string[];
    } | undefined;
    const wm = typeof st?.commandMentionsSelf === 'boolean'
      ? st.commandMentionsSelf
      : (typeof st?.mention?.wasMentioned === 'boolean' ? st.mention.wasMentioned : undefined);
    const hints = Array.isArray(st?.botHints)
      ? st.botHints
      : (config.appId ? [config.appId] : undefined);
    return extractSlashCommandTextForSelf({
      content: String(m.content ?? ''),
      isGroup: String(m.kind ?? '') === 'group',
      wasMentioned: wm,
      mentions: Array.isArray(m.mentions) ? (m.mentions as MentionLike[]) : undefined,
      rawEventType: typeof m.rawEventType === 'string' ? m.rawEventType : undefined,
      selfHints: hints,
    }) !== null;
  };

  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    // 完全不思考(nothink, 2026-09-07 主人定): QQ 入站不唤醒 LLM, 但消息要照常进入上下文。
    // 这里直接交 handleInbound —— 它的 nothink 分支会把组装好的 user/message append 进会话
    // (不 followup 不唤醒), 下次 web/真人唤醒时 AI 看到完整记录。不走下方群冷却/派发链(防丢)。
    const outMode = (config as { outboundMode?: string }).outboundMode || 'adaptive';
    if (outMode === 'nothink') {
      const nm = ctx.message as unknown as Record<string, unknown>;
      const kind0 = String(nm.kind ?? '');
      // 面向本机（或无 @ 广播）的斜杠命令放行 → 走下方 slash 层；群聊 `@其他机器人 /cmd` 不按本机命令放行
      if (isSelfSlashCmd(ctx, nm)) return next();
      if (kind0 === 'group' || kind0 === 'c2c') {
        try {
          await handleInbound(nm, manager, config, logger, ctx.state);
        } catch (err) {
          logger.error(`[nothink] handleInbound(append) 异常: ${err instanceof Error ? err.message : String(err)}`);
        }
        return; // 吞掉本消息(已 append 记录), 不触发任何回合
      }
      return next();
    }

    const c = cfg();
    if (!c.enabled) return next();

    const msg = ctx.message as unknown as Record<string, unknown>;
    const kind = String(msg.kind ?? '');
    if (kind !== 'group' && kind !== 'c2c') return next();

    // 面向本机（或无 @ 广播）的斜杠命令不聚合: 保 /approve、/bot-stop、/help 等即时响应；`@其他机器人 /cmd` 不放行
    if (isSelfSlashCmd(ctx, msg)) return next();
    const content = stripLeadingMentions(String(msg.content ?? ''));

    const wasMentioned =
      (ctx.state as { mention?: { wasMentioned?: boolean } })?.mention?.wasMentioned === true;

    const peerId = peerOfMessage(msg as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string }).peerId;
    if (!peerId) return next();
    const key = `${kind}:${peerId}`;
    const hasPendingWindow = (windows.get(key)?.entries?.length ?? 0) > 0;

    // ★ 2026-12-18：扩展用 caps.setBusySendMode('queue') 让本会话「专注」时，
    //   @ 秒回（mentionDelayed=false）与 silenceSec=0 这两条「立即放行」捷径在 AI 回合进行中也要进窗口排队，
    //   否则 handleInbound 见忙会直接 inject，扩展拿到的「已专注」就是假的。
    //   另外若该会话窗口里已有待发旧消息（例如刚结束忙回合、旧消息还在等计时器），新消息也先并入同一窗口按序派发，避免后发先至。
    const checkQueueOverrideWhileBusy = (): boolean => {
      try {
        const sc: 'group' | 'c2c' = kind === 'group' ? 'group' : 'c2c';
        const getOv = (manager as { getBusySendModeOverride?: (s: string, p: string) => { mode?: string } | undefined }).getBusySendModeOverride;
        if (typeof getOv !== 'function') return false;
        if (getOv.call(manager, sc, String(peerId))?.mode !== 'queue') return false;
        return manager.findByPeer(sc, String(peerId))?.turnActive === true;
      } catch { return false; }
    };
    let queueOverrideWhileBusy = checkQueueOverrideWhileBusy();

    const silenceCfgMs = Math.max(0, num(c.silenceSec, DEFAULTS.silenceSec)) * 1000;
    const maxMsgs = Math.max(1, Math.floor(num(c.maxMsgs, DEFAULTS.maxMsgs)));
    const wantInstant = (wasMentioned && c.mentionDelayed === false) || silenceCfgMs <= 0;
    // 无待发窗口且不在忙时专注覆盖下：保持原有即时放行语义；
    // 若同 peer 仍有在途 flush（如慢文件静默下载），必须先等前一批落盘完毕并复查专注覆盖/待发窗口再决定是否直放。
    if (wantInstant && !queueOverrideWhileBusy && !hasPendingWindow) {
      const pendingFlush = peerFlushTail.get(key);
      if (pendingFlush) {
        await pendingFlush.catch(() => {});
        if (disposed) return;
        queueOverrideWhileBusy = checkQueueOverrideWhileBusy();
        const nowHasPending = (windows.get(key)?.entries?.length ?? 0) > 0;
        if (!queueOverrideWhileBusy && !nowHasPending) return next();
      } else {
        return next();
      }
    }
    // 专注覆盖走窗口时给一个最短静默（flush 判忙后会一直 defer 到 turn/end）
    const silenceMs = silenceCfgMs > 0 ? silenceCfgMs : 800;

    let w = windows.get(key);
    if (!w) {
      w = { entries: [], timer: null };
      windows.set(key, w);
    }
    // 防御: 窗口保留等冷却期间可能持续进消息 → 超上限丢最老(只留最近 100 条)并释放被丢弃条目的去重认领
    if (w.entries.length >= 100) {
      settleClaims(w.entries.splice(0, w.entries.length - 80), 'release');
    }
    const ts = msgTs(msg);
    const arrivedAt = Date.now();
    // ★★ 2026-11-02（主人实测：群里同一个人一直说话，send_media 报「msgid 已经过期,不能回复」）——
    //   根因：`record.replyTarget.msgId` 只在 **flush（真正派发）** 时才更新；而聚合窗口的逻辑是
    //   「说话的人还在说 → 重新计时」，所以同一人连续刷屏时窗口迟迟不 flush，
    //   msgId 就停在很久以前那条消息上（QQ 的被动回复窗口只有 5 分钟）
    //   ⇒ 这时发文件/图片自然"msgid 过期"。别人插一句（或 @ 触发立即派发）才会刷新，所以看起来
    //   "别人说话才更新"。
    //   修法：**每条入站群消息都顺手刷新 replyTarget.msgId**（不等 flush）——
    //   "正在说话的那个人"本身就是当前最新的可回复目标。
    try {
      const scopeKey = (kind === 'group' ? 'group' : 'c2c') as 'group' | 'c2c';
      const rec = manager.findByPeer(scopeKey, String(peerId)) as
        | { turnDispatched?: boolean; replyTarget?: { scope: string; targetId: string; msgId?: string; platformRef?: Record<string, unknown> } }
        | undefined;
      const mid = String(msg.messageId ?? '');
      const pref = msg.platformRef && typeof msg.platformRef === 'object'
        ? (msg.platformRef as Record<string, unknown>)
        : undefined;
      // 非 QQ 官方 IM 在忙回合中不篡改当前运行回合的 replyTarget（避免冲掉活跃回复的 quote）
      if (rec && mid && !(pref && rec.turnDispatched === true)) {
        rec.replyTarget = {
          scope: scopeKey,
          targetId: String(peerId),
          msgId: mid,
          ...(pref ? { platformRef: pref } : {}),
        };
      }
    } catch { /* ignore */ }
    // 到达日志: 记录"到达本中间件的时刻"+"服务器时间戳", 用于对比官方帧序与真实发送序
    dbg(`arrive key=${key} at=${arrivedAt} ts=${String(msg.timestamp ?? '')} parsedTs=${ts} id=${String(msg.messageId ?? '').slice(0, 14)} mention=${wasMentioned} content=${JSON.stringify(content.slice(0, 30))}`);
    // 只有"比窗口现有消息更新"的消息才算最近说话者继续开口 → 重置静默计时;
    // 乱序补到的旧消息(服务器时间更早)只入窗口, 不延长等待。
    let maxTs = 0;
    for (let i = 0; i < w.entries.length; i++) {
      const e = w.entries[i];
      if (e && e.ts > maxTs) maxTs = e.ts;
    }
    const isNewer = ts >= maxTs;
    const incomingClaim = (ctx.state as {
      __ingressClaim?: { commit: () => void; release: () => void; take?: () => void };
    } | undefined)?.__ingressClaim;
    incomingClaim?.take?.();
    w.entries.push({
      msg: { ...msg }, wasMentioned, ts,
      // 2026-10-07: 插话只有文本通道 → 把中间件处理结果(语音转写)一起存着, 拼插话文本时用
      processed: (ctx.state as { processed?: unknown } | undefined)?.processed,
      // ★ 2026-10-12: 入站扩展的 forceWake 必须**随条目**存下来（flush 时会新建 state，见 hasForceWake）
      forceWake: (ctx.state as { qqInboundForceWake?: unknown } | undefined)?.qqInboundForceWake === true,
      silentOnly: (ctx.state as { qqInboundSilentOnly?: unknown } | undefined)?.qqInboundSilentOnly === true,
      silentOnlyReason: typeof (ctx.state as { qqInboundSilentOnlyReason?: unknown } | undefined)?.qqInboundSilentOnlyReason === 'string'
        ? (ctx.state as { qqInboundSilentOnlyReason: string }).qqInboundSilentOnlyReason
        : undefined,
      ...(incomingClaim ? { ingressClaim: { commit: incomingClaim.commit, release: incomingClaim.release } } : {}),
    });
    // 若上游（如官方 IM 媒体落盘器）已在 state.downloadedFiles 中完成非图片文件落盘，注入窗口缓存供 flush 直接复用
    const preDl = (ctx.state as { downloadedFiles?: DownloadedFile[] } | undefined)?.downloadedFiles;
    if (Array.isArray(preDl) && preDl.length > 0) {
      if (!w.preDownloadedByUrl) w.preDownloadedByUrl = new Map();
      for (const f of preDl) {
        if (f && f.downloaded !== false && f.url && f.localPath) {
          w.preDownloadedByUrl.set(f.url, f);
        }
      }
    }
    // 2026-10-01: 把上游 quoteRef 解析好的引用存到窗口上（flush 时用）
    const _q = (ctx.state as { quote?: unknown }).quote;
    if (_q) {
      w.quote = _q;
      // 2026-10-01: 同时按本条消息 id 绑一份 —— flush 时只认"当前这条"的引用
      const _mid = String((msg as { messageId?: string }).messageId ?? '');
      if (_mid) { if (!w.quoteByMsg) w.quoteByMsg = new Map(); w.quoteByMsg.set(_mid, _q); }
    }
    const _nl = (ctx.state as { nameLookup?: unknown }).nameLookup;
    if (typeof _nl === 'function') w.nameLookup = _nl as (id: string) => string | undefined;
    dbg(`  win=${w.entries.length} new=${isNewer} order=[${w.entries.map(e => JSON.stringify(String(e.msg.content ?? '').slice(0, 16))).join(',')}]`);
    if (isNewer) {
      // 最近说话者(按服务器时间)刚又开口 → 重新等 ta 停口 silenceMs
      clearTimer(w);
      w.timer = setTimeout(() => void flush(key, w as DebounceWindow), silenceMs);
      w.timer.unref?.();
    }

    // 攒满上限、或原应即时放行但为保序并入了待发窗口（回合已空闲）→ 立即按序派发整窗
    if (w.entries.length >= maxMsgs || (wantInstant && !queueOverrideWhileBusy && hasPendingWindow)) {
      void flush(key, w);
      return;
    }
    // 吞掉本消息(不调 next): 群消息已被链第4步 mediaHistoryBuffer 记录, 延迟到 flush 直连派发
  };

}
