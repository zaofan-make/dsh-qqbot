/**
 * SessionManager — 管理 QQ peer → dsh Agent 的映射和生命周期
 *
 * sessionKey 格式: `qqbot:${appId}:${kind}:${peerId}`
 *   - c2c:   peerId = senderId (用户 openid)
 *   - group: peerId = groupOpenid
 *
 * SessionId 由 sessionKey 确定性派生（SHA-256），
 * 保证同一个用户/群的消息始终路由到同一个会话，
 * 重启后可根据 key 恢复 session。
 *
 * 支持 agent-presets 系统：通过 setup hook 在 create/resume 时
 * 挂载 preset（工具集、prompt sections 等），实现场景化配置。
 */
import { randomUUID } from 'node:crypto';
import { applyToolSlim } from '../slim/apply-tools.js';
import { getSlimChoice, slimChoiceFile } from '../slim/choice-store.js';
import { isSlimTone } from '../slim/tones/index.js';
import type { SlimRuntimeConfig, SlimTone } from '../slim/types.js';
import { markSlimSession, readSlimBinding, slimSessionFile, slimLegacySessionFile } from '../slim/session-store.js';
import { deriveSessionIdFromKey } from '../shared/utils.js';
import { resetTurnState, markTurnDispatched, TURN_STALE_MS } from './turn-activity.js';
import {
  normalizeOwnerList,
  resolveInterjectOwner,
  executeInterjectOnRecord,
  type InterjectOptions,
} from './interject-owner.js';
import { WEB_DIRECT_ACTOR, normalizeOwners, sessionIdOf } from './web-direct.js';
import { notifyPeerReset } from '../features/pending-silent.js';
import { SessionLifecycleGate } from './lifecycle-gate.js';
import {
  DeliveryJournal,
  DEFAULT_RECOVERY_MAX_AGE_MS,
  flushSessionDurably,
  getDeliveryJournal,
  hasCordisServiceLookup,
  isMessageInsertedInSessionLog,
  withDeterministicMessageId,
  type DeliveryJournalEntry,
  type RecoverySummary,
} from './delivery-journal.js';

export { WEB_DIRECT_ACTOR };

/** 繁忙时新消息策略：queue = 排队等本回合结束（专注）；interject = 插进当前回合下一步（边聊边干） */
export type BusySendMode = 'queue' | 'interject';

/** 扩展对单会话「插话 / 排队」的临时覆盖（仅内存，重启即恢复设置页配置） */
export interface BusySendModeOverride {
  mode: BusySendMode;
  /** 绝对过期时间戳（ms）；缺省 = 不按时间过期 */
  expiresAt?: number;
  /** true = 本回合 turn/end 时自动撤销 */
  untilTurnEnd?: boolean;
  /** 设置者（扩展名，诊断用） */
  by?: string;
  setAt: number;
}
import { rootOf } from '../shared/root-ctx.js';
import { diagEnabled, diagWrite } from '../shared/diag.js';
import { managersOf } from '../features/session-registry.js';
import { absCwdOf } from '../util/abs-path.js';
import { describeExtCommandReload, describeExtInboundReload, describeExtOutboundReload, reloadExtCommands, reloadExtInbound, reloadExtOutbound } from '../features/ext-reload.js';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import type { ChatScope, Logger, ReplyTarget } from '../types.js';
import type { ImQQBotConfig } from '../config.js';
import { FIXED_CHANNEL_CONTEXT, REFERENCE_CONTEXT } from '../config.js';
import { LATEX_HINT_BLOCK } from '../config.js';
import { describeSessionKind, buildSessionKindHint } from '../features/session-kind.js';
import { ensurePanelToolOnAgent } from '../features/panel-manager.js';
import { clearPendingMemo, takePendingMemo, recallLines } from '../features/people-memo.js';
import { isContextlessActive, contextlessSmartOf, contextlessMemoMaxOf, contextlessWindowOf, getContextless, listContextless } from '../features/contextless-store.js';
import { contextlessSegmentOf, contextlessSegmentKeepOf, contextlessSegmentScoreMinOf } from '../features/contextless-store.js';
import { getSegmentScore } from '../features/segment-score.js';
import { offloadHistoryImages } from '../features/image-offload.js';
// ★ 2026-11-26：把已进上下文的 QQ 图片链接换成本地路径（surfaceOp replace，只动尾部）
import { replaceImagePathsInSurface } from '../features/image-path-surface.js';
// ★ 2026-11-26：pre-step 兜底把 QQ 图片 URL 换成本地路径（后台下载完的在回合开始那一刻生效）
import { lookupImagePath } from '../features/image-path-cache.js';
import { getSessionPrompt } from '../features/session-prompt-store.js';
import { loadKnownThreadParents, parseSessionKey } from '../features/warm-sessions.js';

/**
 * 分段压缩（2026-11-06）：**边界每次现算** —— 取"最后一条 assistant/message 之后"，
 * 那正好就是「上回合结束 → 本回合开始」这一段。
 *
 * 为什么不记账：主人实测发现自记的位置在**第一次**跑时是错的（它指到 surface 开头），
 * 于是压缩会从第 1 个节点起扫、撞上一条很老的 @ 就被保护挡住 ⇒ 白跑。
 * 现算既正确又不怕重启丢状态；更早的部分一个字不动 ⇒ prefix cache 照样命中。
 */

/** 分段压缩用到的最小 session 形状 */
interface SegSessionLike {
  surface?: { nodes?: number[] };
  eventAt?: (seq: number) => unknown;
}
import { trimHistoryForContextless } from '../features/contextless-trim.js';
import { memoForInject, setMemoMaxItems } from '../features/context-memo.js';
import { traceContextless } from '../features/contextless-store.js';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { SettingsReader } from '../model/settings-reader.js';
import { ModelResolver } from '../model/model-resolver.js';
import type { ModelRoute, ModelEntry } from '../model/types.js';
import { IdleEvictor } from './idle-evictor.js';
import type {
  SessionEventLike,
  DshAgent,
  DshAgentHandle,
  SessionsService,
  DshAgentRegistry,
  AgentPresetsLike,
  ModelSwitchMode,
  ModelSwitchModeUsed,
  PresetComposition,
  SessionRecord,
  SessionStatus,
  TokenUsageStats,
} from './types.js';
import type { QQBotSender } from '../transport/outbound-buffer.js';
import { markTurnAborted } from '../gateway/debounce.js';
import { apply as mountChannelTools, readContextPending, writeContextPending, clearContextPending, readReadySummary, checkReadySummarySlot, dropReadySummary, promoteContextSummary, hasUnpromotedSummary, markSummaryNeedPromote, readSummaryNeedPromote, clearSummaryNeedPromote, clearSessionCompactArtifacts, normalizeKeep, syncChannelScopedTools, ensureExtToolsGlobal, waitExtToolsScanIfPending, applyExtToolVisibility, instanceTagOfManager, setCtxEnv, bumpBuiltinMountGen } from '../channel-tools.js';
import { hasPersistedExtGrants } from '../features/ext-grant-store.js';
import { clearExtensionToolsCache } from '../features/extension-store.js';

/**
 * ★★ 2026-12-08：将已提升的上下文摘要注入本回合 `decision.messages`。
 *   文件先不删：pre-step 注完还有 await，用户若点「停止生成」宿主会丢弃本批消息；
 *   下回合开头由 `summaryInSurface` 复核已落库后再删盘。
 */
function injectContextSummaries(
  text: string,
  marker: string,
  dec: { messages?: unknown[] },
  p: unknown,
  log: { info?: (s: string) => void } | undefined,
): boolean {
  const SUM_KIND = 'qqbot:context-summary';
  const sumText = '<system-reminder>\n' + marker + '\n'
    + '[压缩前的上下文摘要 · 之前的你自己写的，只有你看得到]\n'
    + text + '\n</system-reminder>';
  const list = dec.messages ?? [];
  // 本回合已经插过就不再插（宿主偶尔在 step1 连触发两次 pre-step）
  const inBatch = list.some((m) => {
    const mm = m as { source?: { kind?: string }; content?: unknown };
    return mm?.source?.kind === SUM_KIND && extractSummaryContentText(mm?.content).includes(marker);
  });
  if (inBatch) return false;
  // 插入位置：紧随本次 claimed batch 之后（与群守则 / note_to_self 同一做法）
  const claimed = Array.isArray((p as { messages?: unknown[] } | undefined)?.messages)
    ? ((p as { messages?: unknown[] }).messages as unknown[]) : [];
  let at = list.length;
  for (let i = list.length - 1; i >= 0; i--) {
    if (claimed.includes(list[i])) { at = i + 1; break; }
  }
  list.splice(at, 0, {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text: sumText }],
    source: { kind: SUM_KIND, form: 'instructions' },
  });
  log?.info?.('[contextless] 已注入上下文摘要 ' + text.length + ' 字');
  return true;
}

/** 兼容字符串与多块数组提取消息文本（防宿主存成 string 或首块非文本导致漏判） */
function extractSummaryContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const blk of content) {
    if (typeof blk === 'string') out += blk;
    else if (blk && typeof blk === 'object' && typeof (blk as { text?: unknown }).text === 'string') {
      out += (blk as { text: string }).text;
    }
  }
  return out;
}

/**
 * 摘要是否**已经落进 surface**（按唯一 ID 标记 + `<system-reminder>` 外壳判，避免聊天引用误判，
 * 且兼容字符串与多块数组内容，避免误判为未落库导致每回合无限重注）。
 */
function summaryInSurface(agent: unknown, marker: string): boolean {
  if (!marker) return false;
  try {
    const s = (agent as {
      session?: { surface?: { nodes?: unknown[] }; eventAt?: (n: number) => unknown };
    })?.session;
    const nodes = s?.surface?.nodes;
    if (!Array.isArray(nodes) || typeof s?.eventAt !== 'function') return false;
    for (const seq of nodes) {
      const ev = s.eventAt(seq as number) as {
        type?: string;
        data?: { source?: { kind?: string }; content?: unknown };
      };
      if (ev?.type !== 'user/message') continue;
      const srcKind = ev?.data?.source?.kind;
      if (srcKind && srcKind !== 'qqbot:context-summary') continue;
      const txt = extractSummaryContentText(ev?.data?.content);
      if (txt.includes('<system-reminder>') && txt.includes(marker)) return true;
    }
  } catch { /* 拿不到就当没落库，下一回合重试 */ }
  return false;
}
import { createGroupAdmin } from '../api/group-admin.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveSessionDurably, attachSessionToWorkspaceWithRetry, unarchiveSession } from './workspace-attach.js';

/** 通道工具注册诊断: 默认关闭; 设环境变量 QQBOT_DIAG_FILE 启用 */
const SM_DIAG_FILE = process.env.QQBOT_DIAG_FILE || '';
function diagSm(line: string): void {
  if (!SM_DIAG_FILE) return;
  try { appendFileSync(SM_DIAG_FILE, `${new Date().toISOString()} [sm] ${line}\n`); } catch { /* ignore */ }
}

/** agent ctx 上"通道工具已装载"标记(幂等/自愈用) */
/** 智能判断模式的「每轮必做」提示（2026-10-01 主人审过的措辞） */

const CTX_SMART_REMINDER = [
  '【⚠️ 话题判断 · 每轮必做，且必须给出结论】',
  '本会话开着「无上下文模式 · 智能判断」——历史会随每一轮一起送出，**每多带一轮就是在白花主人的钱**。',
  '',
  '**每轮回复前，必须做这件事**：判断当前话题是否已经结束（或对方明显换话题了）。',
  '判断完**立刻动手**，不要想着「再观察一下」：',
  '',
  '  · 话题还在继续 → 不动作（这是唯一可以不动作的情况）',
  '  · 话题已结束 / 明显换向 → **立刻处理**：',
  '      · 这段历史以后用不上 → 调 context_drop',
  '      · 以后还可能用到 → 调 context_compact（keep 默认 3）',
  '      · **犹豫不决时 → 默认 context_compact**（压缩比丢弃安全；要点能写进 note）',
  '',
  '**调之前先写 note**（一句话把这段的要害写下来）——它存进你的备忘，压缩/丢弃都碰不到它。',
  '  ⚠️ note 必须精简：一句话、别超 100 字；写完确认旧的那条已删（备忘有条数上限，超了丢最旧）。',
  '  ⚠️ 不要把「日常寒暄、重复确认、已经写在备忘里的内容」再写一遍。',
  '  · context_memo 只用来看/改/删已有的备忘，**别拿它当随手记的笔记本**。',
  '',
  '**判断标准（拿不准时照这个来）**：',
  '  · 已经聊了 5 轮以上、且中间没有新信息进来 → 可以压',
  '  · 对方换了话题、或开始聊一件跟前面无关的事 → 可以丢',
  '  · 只是「聊得挺热」但内容重复、没有新增结论 → **一样可以压**（热不等于有用）',
].join('\n');
const CTX_TOOLS_READY: unique symbol = Symbol('qqbotChannelToolsReady');

/**
 * DSH 0.3 `data.fork(childId, { at })` 的安全分叉边界计算（对齐 dsh-api-session-controller）：
 * 取最后一个已完成的 `turn/end`，向后吞掉不启动新回合的尾随元数据事件，
 * 遇到新 `turn/start` / `user/message(surfaceOp='append')` / `agent/inbox/spliced` 即停。
 * 无已完成回合时返回 undefined。
 */
export function latestCompletedPrefixBoundary(
  events: readonly { seq?: number; type?: string; surfaceOp?: string }[] | undefined,
): number | undefined {
  if (!Array.isArray(events) || events.length === 0) return undefined;
  let lastTurnEndIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end') {
      lastTurnEndIdx = i;
      break;
    }
  }
  if (lastTurnEndIdx < 0) return undefined;
  const startSeq = events[lastTurnEndIdx]?.seq;
  if (typeof startSeq !== 'number') return undefined;
  let boundary = startSeq;
  for (let i = lastTurnEndIdx + 1; i < events.length; i += 1) {
    const next = events[i];
    if (!next || typeof next.seq !== 'number') break;
    if (
      next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced'
    ) {
      break;
    }
    boundary = next.seq;
  }
  return boundary;
}

export class SessionManager {
  private sessions = new Map<string, SessionRecord>();
  /** 每会话 key 的换代单调代次（用于识别 await dispose/create 期间是否已被并发重建或替换） */
  /** 会话生命周期门闩（短临界区锁 + 单调 resetGen + 已退役 sessionId 集合，防换档并发串场与重入死锁） */
  readonly lifecycleGate = new SessionLifecycleGate();
  /** 无 dataRoot 场景（纯内存测试）下的实例级投递日志兜底 */
  private memoryDeliveryJournal: DeliveryJournal | undefined;
  /** 启动期未决投递恢复幂等标记 */
  private pendingDeliveryRecoveryRan = false;
  private readonly sessionEpoch = new Map<string, number>();
  /** 在途 getOrCreate 索引（sessionId → 正在创建/恢复该 ID 的 sessionKey 集合），供 session-stop/deleted 精准作废尚未入表的在途创建 */
  private readonly inflightCreates = new Map<string, Set<string>>();
  /** 上次 dispose() 抛错的残留自有句柄（sessionId → 句柄集合），供后续 session-stop / session-deleted / disposeAll 重试释放 */
  private readonly pendingDisposeHandles = new Map<string, Set<{ cancel: () => void; dispose: () => Promise<unknown> }>>();

  /** 当前实例的账号作用域标识（用于 notifyPeerReset / onPeerReset 同进程共 dataRoot 账号隔离） */
  resetAccountScope(): string {
    const appId = String((this.config as { appId?: string }).appId ?? '').trim();
    return appId ? `${this.platform}:${appId}` : '';
  }

  private trackInflightCreate(sid: string, key: string): void {
    if (!sid || !key) return;
    let set = this.inflightCreates.get(sid);
    if (!set) {
      set = new Set<string>();
      this.inflightCreates.set(sid, set);
    }
    set.add(key);
  }

  private untrackInflightCreate(sid: string, key: string): void {
    const set = this.inflightCreates.get(sid);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) this.inflightCreates.delete(sid);
  }

  private enqueuePendingDispose(
    sid: string,
    agent: DshAgent,
    handle: DshAgentHandle,
  ): void {
    if (!sid || !handle?.dispose) return;
    let set = this.pendingDisposeHandles.get(sid);
    if (!set) {
      set = new Set();
      this.pendingDisposeHandles.set(sid, set);
    }
    set.add({
      cancel: () => {
        try { agent.cancel({ kind: 'user' }); } catch { /* ignore */ }
      },
      dispose: () => Promise.resolve().then(() => handle.dispose()),
    });
  }

  private scheduleOwnedDispose(
    sid: string,
    key: string,
    record: SessionRecord,
    reason: string,
  ): Promise<unknown> {
    try { record.agent.cancel({ kind: 'user' }); } catch { /* ignore */ }
    return Promise.resolve().then(() => record.handle.dispose()).catch((err) => {
      this.enqueuePendingDispose(sid, record.agent, record.handle);
      this.logger.warn(`${reason} dispose failed (queued for retry): key=${key} sid=${sid} err=${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private retryPendingDisposes(sid: string, reason: string): Promise<unknown>[] {
    const set = this.pendingDisposeHandles.get(sid);
    if (!set || set.size === 0) return [];
    const tasks: Promise<unknown>[] = [];
    for (const entry of [...set]) {
      entry.cancel();
      tasks.push(
        entry.dispose().then(
          () => {
            set.delete(entry);
            if (set.size === 0) this.pendingDisposeHandles.delete(sid);
          },
          (err) => {
            this.logger.warn(`${reason} retry dispose failed: sid=${sid} err=${err instanceof Error ? err.message : String(err)}`);
          },
        ),
      );
    }
    return tasks;
  }
  /** 每会话 key 的原地路由写入代次（用于给原地切换与在途分叉建立共同提交顺序，防止迟到分叉覆盖后来的原地切换） */
  private readonly routeEpoch = new Map<string, number>();
  private bumpEpoch(key: string): number {
    const next = (this.sessionEpoch.get(key) ?? 0) + 1;
    this.sessionEpoch.set(key, next);
    return next;
  }
  private bumpRouteEpoch(key: string): number {
    const next = (this.routeEpoch.get(key) ?? 0) + 1;
    this.routeEpoch.set(key, next);
    return next;
  }
  private readonly evictor: IdleEvictor;
  private readonly modelResolver: ModelResolver;
  /** QQ 通道发送能力(由 bootstrap 注入)；仅作为 qqChannel service 暴露给通道工具，不在此注册工具 */
  private channelSender: QQBotSender | undefined;
  /** 群守则热更新: 每次 system prompt 渲染现读 settings.yaml(SettingsReader fresh 模式) */
  private liveSettingsReader: SettingsReader | undefined;
  /** 需求 A · POC：工具 Schema 精简包装的 disposer（按 agentCtx 存；WeakMap ⇒ 多实例隔离 + 不泄漏） */
  private readonly slimDisposers = new WeakMap<object, () => void>();
  /**
   * 需求 A · POC：本次 setup **允许挂**工具精简的 agentCtx（放行标记）。
   *
   * 判据在 getOrCreate：create = 开关开着；resume = 该 sessionId 有持久化建档记录。
   * ⚠️ 不能用「内存里见过没有」判断新旧 —— 空闲回收 / 重启后 agentCtx 是新对象，
   *   内存集合分不清「已按精简跑过的会话」vs「从未精简的老会话」，
   *   会把新会话 resume 后丢回原版 read ⇒ 反向再打穿一次 KV 前缀缓存（反重力 Major 1）。
   */
  private readonly slimPlans = new WeakMap<object, SlimRuntimeConfig>();

  /** 注入 QQ 通道发送能力(供通道工具)；bootstrap 调用 */
  /**
   * 取本实例的**真发送器**（bootstrap 里那个 QQBotSender：sendMedia / sendTuwenCard /
   * recallLast 全套都在）。
   *
   * 2026-10-30 加：扩展命令以前拿到的 `sender` 是中间件 ctx 上的 SDK bot（只有
   * sendText / sendMarkdown），于是命令侧 `env.image()` / `env.card()` 全部静默返回 false
   * —— 现象就是「/头像 会注入文字、但图发不出来」。这里把真 sender 暴露出去，
   * capsForCmd 优先用它。
   */
  public get sender(): QQBotSender | undefined {
    return this.channelSender;
  }

  public installChannelSender(sender: QQBotSender): void {
    this.channelSender = sender;
  }

  /**
   * 最近一次"建会话"失败的原始错误（2026-10-24 加，issue #18）。
   * 起因：create 抛的错只在 logger 里留一行，命令层统一回「请稍后再试」，
   * 手机上完全没法自助排查（cwd 相对路径就是这么被藏住的）。
   */
  public lastCreateError = '';

  /** 本实例工作目录(多账号独立; 缺省进程 cwd) */
  public get cwd(): string {
    return absCwdOf(this.config.cwd) || process.cwd();
  }

  /** 插件数据根(表情包/.qqbot/扩展统一挂其下; config.dataRoot 缺省=cwd) */
  public get dataRoot(): string {
    return dataRootOf(this.config);
  }

  /** 本实例图库目录(多账号: 每实例数据根独立; config.sticker.dataDir 可覆盖) */
  public get stickerDataDir(): string {
    return stickerDirOf(this.config);
  }

  /** 从持久化台账 `known-chats.jsonl` 反查会话是否为楼中楼话题及其父群 ID（供 Web 恢复/无 platformRef 路径兜底） */
  private lookupKnownThreadParent(scope: ChatScope, peerId: string): { isThread: boolean; parentPeerId?: string } {
    if (scope !== 'group' || !peerId) return { isThread: false };
    try {
      const parents = loadKnownThreadParents(this.resolveDataRootSmart(), this.stickerDataDir);
      const key = `group:${peerId}`;
      if (!parents.has(key)) return { isThread: false };
      const parentId = parents.get(key) || '';
      return { isThread: true, ...(parentId ? { parentPeerId: parentId } : {}) };
    } catch {
      return { isThread: false };
    }
  }

  /** 本实例定时任务目录(多账号: 每实例数据根独立) */
  public get scheduleDataDir(): string {
    return join(dataRootOf(this.config), '.qqbot');
  }

  /** 本实例通道平台（缺省 'qq'；官方 IM 桥接实例为 'lark' 等） */
  public get platform(): string {
    return String((this.config as { platform?: string }).platform ?? '').trim().toLowerCase() || 'qq';
  }

  /** 本实例群管理客户端(懒建; 仅 QQ 通道且 groupAdmin.enabled=true 时可用) */
  public get groupAdmin(): ReturnType<typeof createGroupAdmin> | undefined {
    if (this.platform !== 'qq') return undefined;
    if (!this.config.groupAdmin?.enabled) return undefined;
    if (!this._groupAdmin) {
      this._groupAdmin = createGroupAdmin({ appId: this.config.appId, appSecret: this.config.appSecret });
    }
    return this._groupAdmin;
  }
  private _groupAdmin?: ReturnType<typeof createGroupAdmin>;

  /**
   * 素材上传专用的轻量客户端（2026-10-30）：
   *   md-media 只借它的 apiCall 走 `/v2/media-images` 传图，与「群管理功能开不开」无关。
   *   以前直接复用 groupAdmin，而 groupAdmin.enabled=false 时那个 getter 恒返回 undefined，
   *   于是本地图 markdown 永远不改写，正文把 `![说明](D:\...\x.jpg)` 原样当文本发给群友。
   */
  public get mediaApi(): ReturnType<typeof createGroupAdmin> | undefined {
    if (this.platform !== 'qq') return undefined;
    if (!this._mediaApi) {
      try {
        this._mediaApi = createGroupAdmin({ appId: this.config.appId, appSecret: this.config.appSecret });
      } catch {
        return undefined;
      }
    }
    return this._mediaApi;
  }
  private _mediaApi?: ReturnType<typeof createGroupAdmin>;

  /** 对话内默认管理群(web/非群会话时群工具用它; 空=未配置) */
  public get manageGroup(): string {
    return this.config.groupAdmin?.manageGroup ?? '';
  }

  /** 当前出站模式(adaptive/passive/silent/nothink; 命令与 channel 工具读它显示当前值) */
  public get outboundMode(): string {
    return (this.config as { outboundMode?: string }).outboundMode || 'adaptive';
  }

  /** 实例 settingsNs(多账号实例 id; 无则默认 im-qqbot) */
  public get settingsNs(): string {
    return ((this.config as { settingsNs?: string }).settingsNs ?? '').trim() || 'im-qqbot';
  }

  constructor(
    private readonly ctx: Context,
    private readonly agents: DshAgentRegistry,
    private readonly config: ImQQBotConfig,
    private readonly logger: Logger,
  ) {
    this.modelResolver = new ModelResolver(ctx, config, logger);

    this.evictor = new IdleEvictor(
      this.sessions,
      // ★ 2026-12-08（主人要求 + issue #128 + CodeRabbit Major）：面板里的「会话空闲回收」按**分钟**存
      //   （sessionIdleTimeoutMin），优先于毫秒级的 sessionIdleTimeout。
      //   传**函数**而不是值：回收器每轮 check 重新读 config ⇒ 面板改完就地生效，
      //   不会出现"改了 0 还在回收 / 从 0 改回 30 也不启动"这种要重启才生效的坑。
      //   显式判 undefined/null：0 是合法值（关掉回收），不能被 `||` 吞掉。
      () => {
        const min = this.config.sessionIdleTimeoutMin;
        return (min !== undefined && min !== null)
          ? Number(min) * 60_000
          : this.config.sessionIdleTimeout;
      },
      (key, record) => {
        if (record.adopted) {
          // 借用自 Web/外部的活 Agent：闲置回收仅摘除本插件记录，绝不 cancel/dispose 外部正在查看的会话
          this.logger.info(`detaching idle adopted session (preserving external agent): key=${key}`);
          this.sessions.delete(key);
          return;
        }
        this.logger.info(`evicting idle session: key=${key}`);
        this.sessions.delete(key);
        record.agent.cancel({ kind: 'user' });
        void record.handle.dispose().catch(() => {});
      },
    );

    // 2026-09-11 主人定: 被归档的 QQ 会话在**被消息触发时**自动拉回可见(见 workspace-attach.ts)。
    // 这里不装任何守卫/拦截/定时器 —— 纯触发式, 落点在 getOrCreate 的两条路径上:
    //   ① 命中已有活跃记录 → unarchiveSession(); ② 新建/恢复 → attachSessionToWorkspace()。

    // ★ DSH 0.4.0-alpha.2：监听 workspace/session-stop({ sessionIds }) 与 workspace/session-deleted({ sessionIds })，
    //   在永久删除会话或 stopActivity 归档时及时释放本插件持有的 AgentHandle（释放 session.lock / 写认领），
    //   并在确认永久删除后轮换持久化 sessionId 映射与清理投递日志，避免 deleteSession 超时失败或下次入站复用已删 ID。
    this.installWorkspaceLifecycleListeners();
  }

  private installWorkspaceLifecycleListeners(): void {
    const hostCtx = rootOf(this.ctx) as unknown as {
      on?: (event: string, fn: (...args: unknown[]) => unknown) => (() => void) | unknown;
    } | undefined;
    if (!hostCtx?.on) return;

    const extractIds = (req: unknown): string[] => {
      const r = req as { sessionIds?: unknown; deletedSessionIds?: unknown; sessionId?: unknown } | undefined;
      const rawList: unknown[] = [];
      if (Array.isArray(r?.sessionIds)) rawList.push(...r.sessionIds);
      if (Array.isArray(r?.deletedSessionIds)) rawList.push(...r.deletedSessionIds);
      if (r?.sessionId !== undefined && r?.sessionId !== null) rawList.push(r.sessionId);
      const out: string[] = [];
      for (const item of rawList) {
        const s = String(item ?? '').trim();
        if (s && !out.includes(s)) out.push(s);
      }
      return out;
    };

    try {
      const offStop = hostCtx.on('workspace/session-stop', async (req: unknown) => {
        if (this.disposed) return;
        const ids = extractIds(req);
        if (ids.length === 0) return;
        const idSet = new Set(ids);
        const disposeTasks: Promise<unknown>[] = [];
        const bumpedKeys = new Set<string>();
        for (const [key, record] of [...this.sessions.entries()]) {
          const sid = String(record.sessionId ?? '');
          if (!idSet.has(sid)) continue;
          // 推进 epoch 与 lifecycleGate 代次（但不退役 sessionId，保留可逆归档后续接能力），
          // 既防在途 getOrCreate 发布旧句柄，也阻断已取得旧 record、正等待 callWakeHooks 的入站向已释放 Agent 派发
          this.bumpEpoch(key);
          this.lifecycleGate.bumpResetGen(key);
          bumpedKeys.add(key);
          this.sessions.delete(key);
          this.webDirectTurnSessions.delete(sid);
          this.clearTurnScopedBusyOverride(sid);
          if (!record.adopted) {
            disposeTasks.push(this.scheduleOwnedDispose(sid, key, record, 'workspace/session-stop'));
          }
          this.logger.info(`workspace/session-stop released session: key=${key} sid=${sid}${record.adopted ? ' (adopted detached)' : ''}`);
        }
        // 即使会话尚未写入 this.sessions（例如首次建档或闲置回收后正卡在 getOrCreate 的 resume/create await 中），
        // 也通过在途跟踪表与持久化当前绑定推进 epoch（不触碰 lifecycleGate 也不改映射，保留可逆归档能力），
        // 防止在途创建返回后抢占 session.lock 导致 deleteSession 超时；同时重试此前 dispose 失败的残留句柄。
        for (const sid of ids) {
          this.webDirectTurnSessions.delete(sid);
          this.clearTurnScopedBusyOverride(sid);
          disposeTasks.push(...this.retryPendingDisposes(sid, 'workspace/session-stop'));
          const inflightKeys = this.inflightCreates.get(sid);
          if (inflightKeys) {
            for (const ik of inflightKeys) {
              if (!bumpedKeys.has(ik)) {
                this.bumpEpoch(ik);
                bumpedKeys.add(ik);
              }
            }
          }
          const mappedKey = this.sessionKeyOfSession(sid);
          // 仅当该 key 当前仍绑定到被停 sid 时才推进 epoch，避免归档/停止历史旧档时打断已换档的后继会话
          if (mappedKey && !bumpedKeys.has(mappedKey) && this.currentSessionId(mappedKey) === sid) {
            this.bumpEpoch(mappedKey);
            bumpedKeys.add(mappedKey);
          }
        }
        if (disposeTasks.length > 0) {
          await Promise.allSettled(disposeTasks);
        }
      });
      if (typeof offStop === 'function') this.hostListenerDisposers.push(offStop as () => void);
    } catch { /* 宿主未注册该事件时静默跳过 */ }

    try {
      const offDeleted = hostCtx.on('workspace/session-deleted', async (req: unknown) => {
        if (this.disposed) return;
        const ids = extractIds(req);
        if (ids.length === 0) return;
        const idSet = new Set(ids);

        // 1. 同步摘除任何仍残留内存的句柄（若 session-stop 未能提前命中），先登记 dispose 任务但不急着 await
        const disposeTasks: Promise<unknown>[] = [];
        const touchedBySid = new Map<string, Set<string>>();
        for (const [key, record] of [...this.sessions.entries()]) {
          const sid = String(record.sessionId ?? '');
          if (!idSet.has(sid)) continue;
          let keySet = touchedBySid.get(sid);
          if (!keySet) {
            keySet = new Set<string>();
            touchedBySid.set(sid, keySet);
          }
          keySet.add(key);
          this.bumpEpoch(key);
          this.sessions.delete(key);
          this.webDirectTurnSessions.delete(sid);
          this.clearTurnScopedBusyOverride(sid);
          if (!record.adopted) {
            disposeTasks.push(this.scheduleOwnedDispose(sid, key, record, 'workspace/session-deleted'));
          }
        }

        // 2. 在 await 句柄释放之前同步完成映射轮换、代次退役与投递日志丢弃，
        //    彻底消除「dispose 尚未结束时并发消息按旧 ID 复活已删会话」及「await 期间实例已销毁」的窗口。
        //    同时严格区分「历史归属」与「当前绑定」：若用户已换档到后继会话 F 后再删旧派生档 D，
        //    只清 D 自身的投递日志与压缩产物，绝不改写当前绑定 F 或重置 peer 级状态。
        const dr = this.resolveDataRootSmart();
        const accountScope = this.resetAccountScope();
        for (const sid of ids) {
          this.webDirectTurnSessions.delete(sid);
          this.clearTurnScopedBusyOverride(sid);
          disposeTasks.push(...this.retryPendingDisposes(sid, 'workspace/session-deleted'));
          try { this.getDeliveryJournal().dropBySession(sid, 'session-deleted'); } catch { /* ignore */ }
          const ownedKey = this.sessionKeyOfSession(sid);
          if (ownedKey && dr) {
            try { clearSessionCompactArtifacts(dr, ownedKey, sid); } catch { /* ignore */ }
          }

          const boundKeysForSid = new Set<string>();
          if (ownedKey && this.currentSessionId(ownedKey) === sid) {
            boundKeysForSid.add(ownedKey);
          }
          const memKeys = touchedBySid.get(sid);
          if (memKeys) {
            for (const tk of memKeys) {
              const curSid = this.currentSessionId(tk);
              if (!curSid || curSid === sid) boundKeysForSid.add(tk);
            }
          }
          const inflightKeys = this.inflightCreates.get(sid);
          if (inflightKeys) {
            for (const ik of inflightKeys) {
              if (this.currentSessionId(ik) === sid) boundKeysForSid.add(ik);
            }
          }

          for (const key of boundKeysForSid) {
            this.bumpEpoch(key);
            this.lifecycleGate.bumpResetGen(key, sid);
            // 与 remove() 同口径：轮换为全新随机 sessionId，防止下次入站重新派生已被删除/退役的确定性 ID
            const nextFreshSid = SessionId(randomUUID());
            try { this.modelResolver.setSessionId(key, nextFreshSid); } catch { /* ignore */ }
            try { this.modelResolver.clearSessionCfg(key); } catch { /* ignore */ }
            try { clearPendingMemo(key); } catch { /* ignore */ }
            try { if (dr) clearSessionCompactArtifacts(dr, key, sid); } catch { /* ignore */ }
            const parsed = SessionManager.parseAnySessionKey(key);
            if (parsed) {
              try { notifyPeerReset(dr, `${parsed.scope}:${parsed.peerId}`, accountScope); } catch { /* ignore */ }
            }
            this.logger.info(`workspace/session-deleted rotated mapping: key=${key} deleted=${sid} next=${nextFreshSid}`);
          }
        }

        // 3. 最后等待残留句柄释放完成
        if (disposeTasks.length > 0) {
          await Promise.allSettled(disposeTasks);
        }
      });
      if (typeof offDeleted === 'function') this.hostListenerDisposers.push(offDeleted as () => void);
    } catch { /* 宿主未注册该事件时静默跳过 */ }
  }

  /**
   * 动态获取 sessions 服务（fork 能力，可选）
   */
  private getSessionsService(): SessionsService | undefined {
    try {
      return this.ctx.get('sessions') as SessionsService | undefined;
    } catch {
      return undefined;
    }
  }

  // ── 模型相关（委托给 ModelResolver） ──

  /**
   * 可选的**思考强度**档位（2026-11-08）。
   * 优先问宿主 `llm.reasoningEfforts?.()`；拿不到就给常见几档（deepseek 适配器是 off/low/high/max）。
   * ⚠️ 只是"可选项"，真正支不支持由 provider/模型自己决定 —— 传错档位适配器会报错，所以尽量用宿主给的。
   */
  /**
   * **某个模型**真实支持的思考档位（给 `/bot-model` 的强度卡片用）。
   *
   * 走 `resolveModelInfo` —— 宿主门面里**没有** `llm.reasoningEfforts()`（0 命中），
   * 所以旧实现永远回落成硬编码的 `['off','low','high','max']`，于是**不管什么模型卡片都列这四档**
   * （用户实测：火山豆包没配思考档位，卡片照样给他列）。
   *
   * @returns 空数组 = 该模型不支持思考 / 拿不到能力信息 ⇒ **调用方不要列档位**
   */
  async listModelEfforts(provider: string, model: string): Promise<string[]> {
    try { return await this.modelResolver.getEffortsFor(provider, model); } catch { return []; }
  }

  /**
   * 全局兜底档位（旧接口，仍是卡片以外几处的默认值）。
   *
   * ⚠️ 别拿它去给"某个模型"列选项 —— 它不知道模型是谁。要列某模型的档位用 `listModelEfforts`。
   */
  async listReasoningEfforts(): Promise<string[]> {
    try {
      const llm = this.ctx.get('llm') as { reasoningEfforts?: () => Promise<unknown> | unknown } | undefined;
      const got = llm && typeof llm.reasoningEfforts === 'function' ? await llm.reasoningEfforts() : undefined;
      if (Array.isArray(got) && got.length > 0) return got.map((x) => String(x));
    } catch { /* 宿主没有就回落 */ }
    return ['off', 'low', 'high', 'max'];
  }

  /** 读取宿主 agent 当前实际生效的模型路由（优先 agent.model.current()，旧宿主回退 agent.options） */
  private readAgentModelRoute(agent: DshAgent): ModelRoute | undefined {
    try {
      const m = (agent as unknown as { model?: { current?: () => unknown } }).model;
      const cur = m && typeof m.current === 'function'
        ? (m.current() as { provider?: string; model?: string; reasoningEffort?: string } | undefined)
        : undefined;
      if (cur?.provider && cur?.model) {
        return {
          provider: cur.provider,
          model: cur.model,
          ...(typeof cur.reasoningEffort === 'string' ? { effort: cur.reasoningEffort } : {}),
        };
      }
    } catch { /* fail-soft */ }
    try {
      const o = (agent as unknown as { options?: { provider?: string; model?: string; reasoningEffort?: string } }).options;
      if (o?.provider && o?.model) {
        return {
          provider: o.provider,
          model: o.model,
          ...(typeof o.reasoningEffort === 'string' ? { effort: o.reasoningEffort } : {}),
        };
      }
    } catch { /* fail-soft */ }
    return undefined;
  }

  getEffectiveModel(scope: ChatScope, peerId: string): ModelRoute | undefined {
    const key = this.sessionKey(scope, peerId);
    const rec = this.sessions.get(key);
    // 2026-09-11: 优先读宿主 agent 实际生效模型 —— web 会话级模型设置会改宿主
    // agent.model.current() / agent.options(推理真用那个); 探测失败(fail-soft)回落配置链。
    if (rec?.agent) {
      const liveRoute = this.readAgentModelRoute(rec.agent);
      if (liveRoute) return liveRoute;
    }
    // 2026-09-11: 模型偏好绑定会话 —— 取当前会话的 sessionId 查 override
    const sid = rec?.sessionId ?? this.currentSessionId(key);
    return this.modelResolver.getEffectiveRoute(key, sid);
  }

  /** 当前实例是否开启「开新会话时归档旧会话」（默认开） */
  isArchiveOnNewSessionEnabled(): boolean {
    return this.config.archiveOnNewSession !== false;
  }

  /** 读取当前活跃会话 ID（无活跃会话返回 undefined） */
  getActiveSessionId(scope: ChatScope, peerId: string): string | undefined {
    return this.sessions.get(this.sessionKey(scope, peerId))?.sessionId;
  }

  /**
   * 预判切到目标模型时是否会触发「换会话（fork/新开）」分支（给 `/model` 弹切换方式确认卡片用）：
   * - 无活跃会话 → 不会换会话（直接存偏好）；
   * - 同服务商且同模型（仅改思考强度或无变化）→ 不会换会话（直接原地更新）；
   * - 活跃会话且服务商或模型发生变化 → 会触发换会话分支，且标注是否跨服务商与当前会话 ID。
   */
  willSwitchModelChangeSession(
    scope: ChatScope,
    peerId: string,
    target: { provider: string; model: string },
  ): { willChange: boolean; crossProvider: boolean; current?: ModelRoute; sessionId?: string } {
    const key = this.sessionKey(scope, peerId);
    const record = this.sessions.get(key);
    const current = this.getEffectiveModel(scope, peerId);
    if (!record) return { willChange: false, crossProvider: false, current };
    if (current && current.provider === target.provider && current.model === target.model) {
      return { willChange: false, crossProvider: false, current, sessionId: record.sessionId };
    }
    const crossProvider = Boolean(current && current.provider !== target.provider);
    return { willChange: true, crossProvider, current, sessionId: record.sessionId };
  }

  /**
   * 切换模型（默认 fork 新开子会话保留上下文；支持显式 mode='in-place' 原地切换或 'fresh' 全新空会话）。
   * ⚠️ 2026-09-11 主人定: 模型偏好改为绑定会话(sessionId)——override 存到 fork 后的
   *    新会话 id, 使新会话/新档不再继承 peer 级旧偏好(修复"新建会话默认火山")。
   */
  async setModelOverride(
    scope: ChatScope,
    peerId: string,
    inputRoute: ModelRoute,
    opts?: {
      mode?: ModelSwitchMode;
      confirmIfActive?: boolean;
      expectedSessionId?: string;
      /** 可选请求归属守卫：在异步 sanitizeRouteAsync 结束后复检，返回 false 即视为已被更新请求取代 */
      isStillValid?: () => boolean;
    },
  ): Promise<
    ModelRoute & {
      superseded?: boolean;
      sessionChanged?: boolean;
      modeUsed?: ModelSwitchModeUsed;
      sessionId?: string;
      archiveRequested?: boolean;
      noCompletedTurnFallback?: boolean;
      current?: ModelRoute;
      crossProvider?: boolean;
    }
  > {
    const key = this.sessionKey(scope, peerId);
    const mode: ModelSwitchMode = opts?.mode ?? 'fork';
    // ★ 2026-11-29（CodeRabbit 严重）：**写路径也必须清洗档位**。
    const route = await this.modelResolver.sanitizeRouteAsync(inputRoute);

    // ★ 2026-12-17（CodeRabbit Minor）：发卡失败回退等异步调用在 sanitizeRouteAsync 后复检请求是否仍归属本操作
    if (typeof opts?.isStillValid === 'function' && !opts.isStillValid()) {
      this.logger.warn(`setModelOverride: 请求在异步路由清洗期间已被更新请求替换，跳过写入 key=${key}`);
      return { ...route, superseded: true };
    }

    const record = this.sessions.get(key);
    // ★ 2026-12-17（CodeRabbit Major）：确认卡 / 发卡回退传入了授权时的 sourceSessionId；
    //   在异步 sanitizeRouteAsync 完成后、进入任何写入分支前再次校验，若原会话已消失或换代则拒绝执行。
    if (opts?.expectedSessionId) {
      if (!record || record.sessionId !== opts.expectedSessionId) {
        this.logger.warn(
          `setModelOverride: 授权会话已变更（expected=${opts.expectedSessionId}, current=${record?.sessionId ?? 'none'}），跳过写入 key=${key}`,
        );
        return { ...route, superseded: true, sessionChanged: true };
      }
    }
    if (!record) {
      // 无活跃会话：fresh 时轮换全新 sessionId 并推进代次（使正在进行的旧会话 resume 失效并按新 ID 重试），
      // 否则挂到当前/派生 sessionId(下次 create/resume 会命中)
      const sid = mode === 'fresh' ? SessionId(randomUUID()) : this.currentSessionId(key);
      if (mode === 'fresh') {
        this.bumpEpoch(key);
        this.modelResolver.setSessionId(key, sid);
      }
      this.modelResolver.setOverride(key, sid, route);
      this.logger.info(`model pref saved (no active session, mode=${mode}): key=${key} sid=${sid} → ${route.provider}/${route.model}`);
      return { ...route, modeUsed: 'deferred', sessionId: sid };
    }

    // ★ 2026-11-08：**同模型同强度 → 什么都不用做**（除非显式选 fresh 开全新空会话）。
    //   仅"思考强度"变化也不 fork —— 强度是随请求下发的，改活动 agent 的选择即可。
    const cur = this.getEffectiveModel(scope, peerId);
    if (mode !== 'fresh' && cur && cur.provider === route.provider && cur.model === route.model) {
      // 未显式指定新档位且未请求清档 → 沿用当前档位，视为无改动（避免误报 effort-only）
      const noEffortChange = (!route.effort && !route.effortCleared)
        || (route.effortCleared && !cur.effort)
        || (Boolean(route.effort) && (cur.effort ?? '') === route.effort);
      if (noEffortChange) {
        this.logger.info(`model pref unchanged: key=${key} → ${route.provider}/${route.model}${cur.effort ? ` effort=${cur.effort}` : ''}`);
        return { ...route, ...(cur.effort ? { effort: cur.effort } : {}), modeUsed: 'unchanged', sessionId: record.sessionId };
      }
      if (!this.applyModelRoute(record.agent, route, 'effort-only')) {
        throw new Error(`当前宿主不支持原地修改思考强度（${route.provider}/${route.model}），原会话未修改`);
      }
      this.bumpRouteEpoch(key);
      this.modelResolver.setOverride(key, record.sessionId, route);
      this.logger.info(`model effort updated (no fork): key=${key} effort=${route.effort ?? 'default'}`);
      return { ...route, modeUsed: 'effort-only', sessionId: record.sessionId };
    }

    // ★ TOCTOU 复检：异步 sanitizeRouteAsync 期间若出现了新的活跃会话且调用方未指定切换模式，
    //   不跳过确认卡直接 fork，而是把 'confirm-needed' 交回调用方弹出切换方式确认卡。
    if (opts?.confirmIfActive && !opts?.mode) {
      return {
        ...route,
        modeUsed: 'confirm-needed',
        sessionId: record.sessionId,
        current: cur,
        crossProvider: Boolean(cur && cur.provider !== route.provider),
      };
    }

    // 原地切换模式（用户明确在卡片选了「当前会话原地切换」）：直接写 agent.model.select，不 fork 不换 sessionId
    // 写入失败时必须报错而非静默保存覆盖或偷偷 fork；成功后推进 routeEpoch 阻断在途旧分叉覆盖本次原地切换
    if (mode === 'in-place') {
      if (!this.applyModelRoute(record.agent, route, 'in-place')) {
        throw new Error(`宿主未能原地切换模型（${route.provider}/${route.model}），原会话未修改`);
      }
      this.bumpRouteEpoch(key);
      this.modelResolver.setOverride(key, record.sessionId, route);
      this.logger.info(`model switched in-place: key=${key} sid=${record.sessionId} → ${route.provider}/${route.model}`);
      return { ...route, modeUsed: 'in-place', sessionId: record.sessionId };
    }

    // fork 旧会话历史作为子会话（mode='fork'）或全新空会话（mode='fresh'）
    const inherit = mode !== 'fresh';
    const forkResult = await this.forkCurrentSession(key, record, route, inherit);
    // fork 后 record.sessionId = childId；override 挂到新会话(会话级绑定)
    if (forkResult.status === 'committed') {
      this.modelResolver.setOverride(key, record.sessionId, route);
      const actualMode: ModelSwitchModeUsed = forkResult.inheritedHistory ? 'fork' : 'fresh';
      const noCompletedTurnFallback = inherit && !forkResult.inheritedHistory;
      this.logger.info(
        `model pref saved (${actualMode}${noCompletedTurnFallback ? '/no-completed-turn' : ''}): key=${key} sid=${record.sessionId} → ${route.provider}/${route.model}`,
      );
      return {
        ...route,
        modeUsed: actualMode,
        sessionId: record.sessionId,
        archiveRequested: forkResult.archiveRequested,
        ...(noCompletedTurnFallback ? { noCompletedTurnFallback: true } : {}),
      };
    }
    if (forkResult.status === 'degraded') {
      this.modelResolver.setOverride(key, forkResult.sessionId, route);
      this.logger.info(`model pref saved (degraded ${inherit ? 'fork' : 'fresh'}): key=${key} sid=${forkResult.sessionId} → ${route.provider}/${route.model}`);
      return { ...route, modeUsed: 'degraded', sessionId: forkResult.sessionId };
    }
    if (forkResult.status === 'route-failed') {
      throw new Error(`新子会话写入模型路由失败（${route.provider}/${route.model}），已释放子会话并保持原会话不变`);
    }
    // 'superseded'：明确通知调用方本次切换已被更新操作取代，未生效
    return { ...route, superseded: true };
  }

  /**
   * 开新会话(2026-09-08 修 /bot-new 假实现; 同日加 preset 切换):
   * 当前会话 fork 成 childId(旧会话存档为 parent, 磁盘记录仍在可回看),
   * 用同模型建新 agent 替换活跃记录。inherit=true 继承旧对话上下文(切模型用);
   * false = 全新空档(不继承旧上下文, 旧会话存档可回看)。
   * presetId 给定时: 记录该会话的 preset 覆盖并用于新档(如 /new code 切人格);
   * 不传则沿用当前生效 preset(config 或之前会话覆盖)。
   * 无活跃记录(会话损坏/重启后没聊过)时不再失败: 轮换 sessionId 直接另起新档。
   * @returns 'forked'=从当前会话 fork 出新档 | 'rotated'=无活跃记录另起全新档 | 'superseded'=被更新的并发操作取代 | 'failed'=创建失败
   */
  async startNewSession(
    scope: ChatScope,
    peerId: string,
    inherit = false,
    presetId?: string,
    fallback?: { replyTarget?: ReplyTarget; senderId?: string },
  ): Promise<'forked' | 'rotated' | 'superseded' | 'failed'> {
    const key = this.sessionKey(scope, peerId);
    const record = this.sessions.get(key);

    // 2026-09-11 主人反馈「炸了的会话在 QQ 上没法弃号重开」:
    // 会话在磁盘上损坏(历史加载失败)时内存里没有活跃记录, 原实现在此直接 return false →
    // QQ 侧 /bot-new 只会回「当前没有活跃会话, 无需开新」, 主人无路可走。
    // 现改为: 轮换 sessionId 直接另起新档(坏档文件原样保留在磁盘, 不删也不修)。
    if (!record) {
      const prevSid = String(this.currentSessionId(key) ?? '');
      const replyTarget: ReplyTarget = fallback?.replyTarget ?? { scope, targetId: peerId };
      try {
        await this.getOrCreate(scope, peerId, fallback?.senderId ?? '', replyTarget, {
          forceNew: true,
          ...(presetId ? { presetOverride: presetId } : {}),
        });
        this.lastCreateError = '';
        this.lifecycleGate.bumpResetGen(key, prevSid || undefined);
        if (prevSid) {
          try { this.getDeliveryJournal().dropBySession(prevSid, 'session-retired'); } catch { /* ignore */ }
        }
        try { notifyPeerReset(this.resolveDataRootSmart(), `${scope}:${peerId}`, this.resetAccountScope()); } catch { /* ignore */ }
        try { clearPendingMemo(key); } catch { /* ignore */ }
        this.logger.info(`startNewSession: 无活跃记录 → 已另起新档 key=${key}${presetId ? ` preset=${presetId}` : ''}`);
        return 'rotated';
      } catch (err) {
        this.lastCreateError = err instanceof Error ? err.message : String(err);
        // ★★ 4.2：被并发的普通入站请求取代 → 明确返回 superseded，
        //   **不能**报 rotated（那会让用户以为开新成功、实际还在旧档）。
        if ((err as { code?: string }).code === 'SESSION_SUPERSEDED') {
          this.logger.warn(`startNewSession: 本次开新被并发请求取代 key=${key}`);
          return 'superseded';
        }
        this.logger.warn(`startNewSession(rotated) failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
        return 'failed';
      }
    }

    // ⚠️ 2026-09-14 修（主人报「一用 /bot-new，所有会话的模型都变成某个 web 会话的了」）：
    //   原来这里取 `getEffectiveRoute` —— 它只看「插件 override / 配置默认链」，
    //   **不读会话实际在用的模型**。会话的模型若是在宿主侧设的（web 上选的，落在 agent.options），
    //   override 里什么都没有 → fork 时掉进 `resolveDefault()`，
    //   而 resolveDefault 读的是宿主**当前默认选择**(agentDefaultModel.currentSelection()) ——
    //   表现就是"所有会话都换成了某一个会话的模型"。改成优先读实际生效模型(getEffectiveModel)。
    // ★ 2026-12-06（CodeRabbit 第七轮 Minor）：显式 `presetId` 不再在 fork 前提前落盘，
    //   改为作为参数传给 forkCurrentSession，仅在身份/代次校验通过（committed / degraded）后持久化，
    //   避免被并发淘汰的操作留下脏人格偏好覆盖胜出者。
    const route = this.getEffectiveModel(scope, peerId)
      ?? this.modelResolver.getEffectiveRoute(key, record.sessionId);
    const forkResult = await this.forkCurrentSession(key, record, route, inherit, presetId);
    // 顺手记进 override（绑到 fork 后的新 sessionId）—— 不然下次 fork / 重启还会掉回默认
    // ★ 同上：区分状态 —— 'superseded'（并发被取代）直接透传；'route-failed' 写入本次原因再返回 failed
    if (forkResult.status === 'superseded') return 'superseded';
    if (forkResult.status === 'route-failed') {
      this.lastCreateError = route
        ? `新子会话写入模型路由失败（${route.provider}/${route.model}），已保留原会话不变`
        : '新子会话写入模型路由失败，已保留原会话不变';
      return 'failed';
    }
    this.lastCreateError = '';
    if (route) {
      if (forkResult.status === 'committed') {
        try { this.modelResolver.setOverride(key, record.sessionId, route); } catch { /* ignore */ }
      } else if (forkResult.status === 'degraded') {
        try { this.modelResolver.setOverride(key, forkResult.sessionId, route); } catch { /* ignore */ }
      }
    }
    try { notifyPeerReset(this.resolveDataRootSmart(), `${scope}:${peerId}`, this.resetAccountScope()); } catch { /* ignore */ }
    try { clearPendingMemo(key); } catch { /* ignore */ }
    return 'forked';
  }

  /** 本会话是否存在持久化记录（休眠旧会话在磁盘上，区别于从未建档的全新对话） */
  private hasPersistedSession(key: string): boolean {
    return Boolean(this.modelResolver.getSessionId(key) || this.modelResolver.getSessionCfg(key));
  }

  /** 当前会话生效 preset: 会话覆盖(/new 指定) > config.preset（绝不读取 pendingPresets，防旧会话 resume 误挂待生效预设） */
  private effectivePreset(key: string): string | undefined {
    const override = this.modelResolver.getSessionPreset(key);
    return override || this.config.preset;
  }

  /** 当前会话实际生效的人格(展示用): 活跃会话仅认运行态 agentPreset（借用活 Agent 未知时不拿待生效预设充数）；仅全新未建档对话回落 pendingPreset */
  getEffectivePreset(scope: ChatScope, peerId: string): string | undefined {
    const key = this.sessionKey(scope, peerId);
    const record = this.sessions.get(key);
    if (record) {
      if (record.agentPreset) return record.agentPreset;
      // 借用宿主活 Agent 且未知其 preset 时返回 undefined，避免拿 pendingPreset 或旧覆盖值误当当前运行人格
      return record.adopted === true ? undefined : this.effectivePreset(key);
    }
    if (!this.hasPersistedSession(key)) {
      return this.modelResolver.getPendingPreset(key) || this.effectivePreset(key);
    }
    return this.effectivePreset(key);
  }

  /** 本会话在 model-prefs.json 中显式记录的人格覆盖（与模型偏好同文件持久化） */
  getRecordedPreset(scope: ChatScope, peerId: string): string | undefined {
    const key = this.sessionKey(scope, peerId);
    return this.modelResolver.getPendingPreset(key) || this.modelResolver.getSessionPreset(key);
  }

  /** 已预约、待下次开新会话（/new 或 /bot-new）切换的人格（独立于 sessionPresets；兼容借用活 Agent 无 agentPreset 的情况） */
  getPendingPreset(scope: ChatScope, peerId: string): string | undefined {
    const key = this.sessionKey(scope, peerId);
    const pending = this.modelResolver.getPendingPreset(key);
    if (!pending) return undefined;
    const record = this.sessions.get(key);
    if (record?.agentPreset && record.agentPreset === pending) return undefined;
    return pending;
  }

  /**
   * 识别宿主 `agentPresets.select()` 抛出的 RemoteError（按 `code` 结构化区分，不用 `instanceof`）。
   */
  private classifyPresetSwitchError(err: unknown): 'locked' | 'no-preset' | 'recompose-failed' {
    const readCode = (v: unknown): string =>
      v && typeof v === 'object' && typeof (v as { code?: unknown }).code === 'string'
        ? String((v as { code: string }).code)
        : '';
    const code = readCode(err) || readCode((err as { cause?: unknown } | null)?.cause);
    if (code === 'agent-preset/locked') return 'locked';
    if (code === 'agent-preset/not-found') return 'no-preset';
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/\bagent-preset\/locked\b/i.test(msg)) return 'locked';
    if (/\bagent-preset\/not-found\b/i.test(msg)) return 'no-preset';
    return 'recompose-failed';
  }

  /**
   * 切换/记录当前会话预设：
   *   - DSH 0.4.1+：优先调 `agentPresets.select(agent, id)`（空会话原地热切并持久化，返回 `'ok'`）；
   *     若当前会话已开始对话触发 `agent-preset/locked`，不破坏当前运行会话，改为写入本会话 `model-prefs.json`
   *     的 `sessionPresets` 记录，下次开新会话（`/new`、`/bot-new`、`/bot-reset`）自动启用，返回 `'deferred'`；
   *   - 当前尚无活跃会话时：校验预设有效后同样写入本会话 `model-prefs.json`，下次开会话自动启用，返回 `'recorded'`；
   *   - DSH 0.4.0 及更早版本：向下兼容回退 `agentPresets.recompose(agent.ctx, id)`；
   *   - 等待期间若当前会话已被 `/new` 等操作替换，返回 `'stale'` 且绝不写回旧预设。
   * @returns 'ok' | 'deferred' | 'recorded' | 'no-session' | 'no-preset' | 'locked' | 'stale' | 'recompose-failed'
   */
  async switchPreset(
    scope: ChatScope,
    peerId: string,
    presetId: string,
  ): Promise<'ok' | 'deferred' | 'recorded' | 'no-session' | 'no-preset' | 'locked' | 'stale' | 'recompose-failed'> {
    const key = this.sessionKey(scope, peerId);
    // 在 await hasPreset 之前保存完整会话快照（record + agent + sessionId + epoch），防止等待期间 /new 替换后误写新会话
    const initialRecord = this.sessions.get(key);
    const startEpoch = this.sessionEpoch.get(key) ?? 0;
    const origAgent = initialRecord?.agent;
    const origSessionId = initialRecord?.sessionId;
    if (!(await this.hasPreset(presetId))) return 'no-preset';

    // 无活跃会话：写入独立 pendingPresets（仅下次新建会话消费，不污染休眠旧会话的 resume）；先校验 epoch 未被并发打断
    if (!initialRecord) {
      if ((this.sessionEpoch.get(key) ?? 0) !== startEpoch || this.sessions.has(key)) {
        this.logger.warn(`switchPreset stale(no-session-race): key=${key} 校验期间会话已创建或更替，放弃写入`);
        return 'stale';
      }
      const persisted = (() => {
        try { return this.modelResolver.setPendingPreset(key, presetId); } catch { return false; }
      })();
      if (!persisted) {
        this.logger.warn(`switchPreset record failed(write): key=${key} preset=${presetId}`);
        return 'recompose-failed';
      }
      const hasDormant = this.hasPersistedSession(key);
      this.logger.info(`switchPreset ${hasDormant ? 'deferred(dormant-session)' : 'recorded(no-session)'}: key=${key} → nextSessionPreset=${presetId}`);
      return hasDormant ? 'deferred' : 'recorded';
    }

    // 解析当前记录：区分「借用记录空闲回收后复用同一 agent + sessionId 重建」与「真正换代为新会话」
    const resolveActiveSameSession = (): SessionRecord | null => {
      const cur = this.sessions.get(key);
      if (!cur) return null;
      if (cur.agent !== origAgent || cur.sessionId !== origSessionId) return null;
      return cur;
    };
    if (!resolveActiveSameSession()) {
      this.logger.warn(`switchPreset stale(before-apply): key=${key} 会话已在校验期间更替，放弃切换`);
      return 'stale';
    }

    const agent = origAgent!;
    const agentCtx = (agent as { ctx?: Context } | undefined)?.ctx;

    try {
      const presets = this.ctx.get('agentPresets') as {
        select?: (targetAgent: unknown, id: string) => Promise<unknown>;
        recompose?: (targetAgentCtx: Context, id: string) => Promise<unknown>;
      } | undefined;
      let appliedPresetId = presetId;
      let channelUsed: 'select' | 'recompose';
      if (presets && typeof presets.select === 'function') {
        channelUsed = 'select';
        const selected = await presets.select(agent, presetId);
        const resolvedStr = typeof selected === 'string'
          ? selected.trim()
          : (selected && typeof selected === 'object' && typeof (selected as { id?: unknown }).id === 'string'
            ? String((selected as { id: string }).id).trim()
            : '');
        if (resolvedStr) appliedPresetId = resolvedStr;
      } else if (presets && typeof presets.recompose === 'function') {
        if (!agentCtx) return 'recompose-failed';
        channelUsed = 'recompose';
        await presets.recompose(agentCtx, presetId);
      } else {
        // 宿主提供预设目录但未暴露原地热切接口 → 写入独立 pendingPresets，供下次开新会话启用（绝不覆写运行会话预设）
        const activeRecord = resolveActiveSameSession();
        if (!activeRecord) return 'stale';
        if (activeRecord.agentPreset && activeRecord.agentPreset === presetId) {
          const cleared = (() => {
            try { return this.modelResolver.clearPendingPreset(key); } catch { return false; }
          })();
          if (!cleared) {
            this.logger.warn(`switchPreset clear-pending failed(no-hot-api): key=${key}`);
            return 'recompose-failed';
          }
          return 'ok';
        }
        const persisted = (() => {
          try { return this.modelResolver.setPendingPreset(key, presetId); } catch { return false; }
        })();
        if (!persisted) {
          this.logger.warn(`switchPreset defer-save failed(write): key=${key} preset=${presetId}`);
          return 'recompose-failed';
        }
        this.logger.info(`switchPreset deferred(no-hot-api): key=${key} → nextSessionPreset=${presetId}`);
        return 'deferred';
      }
      // 并发防写回：等待 select/recompose 期间若会话已真正换代（agent 或 sessionId 改变），放弃写回；
      // 若仅是借用记录重建且仍指向同一 agent + sessionId，则同步更新新记录状态。
      const activeRecord = resolveActiveSameSession();
      if (!activeRecord) {
        this.logger.warn(`switchPreset stale(after-apply): key=${key} 会话已在切换期间重建，放弃写回旧预设`);
        return 'stale';
      }
      // ★ 复审修（CodeRabbit Major）：切换预设后必须刷新 slim ——
      //   own 层不受新预设 restrict 过滤：不拆旧包装会绕过「新预设禁用 read」；
      //   不重新包则从「禁 read」切回「允许 read」也不生效。
      //   独立 try/catch 隔离异常，防止宿主 select 已成功后因 slim 异常导致状态分裂。
      if (agentCtx) {
        try { this.refreshToolSlim(agentCtx); } catch { /* ignore */ }
        // ★ 复审修：热切预设后同步更新该 session 快照里的 presetId（历史随机会话恢复时按它还原预设）
        try {
          const plan = this.slimPlans.get(agentCtx as object);
          const sid = String(origSessionId ?? '');
          if (plan && sid) this.lockSlimSession(sid, plan, appliedPresetId);
        } catch { /* ignore */ }
      }
      // 记录会话 preset 覆盖(重启后恢复同人格; 与 /new 一致)，并清除可能残留的旧预约
      try {
        this.modelResolver.setSessionPreset(key, appliedPresetId);
        this.modelResolver.clearPendingPreset(key);
      } catch { /* ignore */ }
      // 更新当前活跃记录上的 agentPreset 展示字段(会话状态/日志用)
      activeRecord.agentPreset = appliedPresetId;
      this.logger.info(`switchPreset ok: key=${key} → preset=${appliedPresetId} (host ${channelUsed}, 热切不丢历史)`);
      return 'ok';
    } catch (err) {
      const activeRecord = resolveActiveSameSession();
      if (!activeRecord) {
        this.logger.warn(`switchPreset stale(on-error): key=${key} 会话已在切换期间重建，忽略旧会话宿主错误`);
        return 'stale';
      }
      const reason = this.classifyPresetSwitchError(err);
      if (reason === 'locked') {
        // DSH 0.4.1+ 已开始对话的会话锁定人格不可原地热切：
        // 保持当前运行会话的 agentPreset、sessionPresets 与 slim 快照不变，把目标人格记入独立的 pendingPresets，
        // 仅在下次发 /new 或 /bot-new 开新会话时消费生效（空闲回收/重启 resume 旧会话绝不误挂）！
        if (activeRecord.agentPreset && activeRecord.agentPreset === presetId) {
          const cleared = (() => {
            try { return this.modelResolver.clearPendingPreset(key); } catch { return false; }
          })();
          if (!cleared) {
            this.logger.warn(`switchPreset clear-pending failed(locked): key=${key}`);
            return 'locked';
          }
          return 'ok';
        }
        const persisted = (() => {
          try { return this.modelResolver.setPendingPreset(key, presetId); } catch { return false; }
        })();
        if (!persisted) {
          this.logger.warn(`switchPreset locked-save failed(write): key=${key} preset=${presetId}`);
          return 'locked';
        }
        this.logger.info(`switchPreset deferred(locked): key=${key} → nextSessionPreset=${presetId} (active=${activeRecord.agentPreset ?? 'none'})`);
        return 'deferred';
      }
      this.logger.warn(`switchPreset failed(${reason}): key=${key} err=${err instanceof Error ? err.message : String(err)}`);
      return reason;
    }
  }

  /**
   * 需求 A 正式版：给 setup 包一层「本会话要挂的工具精简配置」（plan）。
   *   · create：resolveSlimPlan(key)（单会话选择 > 全局 config.toolSlim）
   *   · resume：slimBindingOf(sessionId)（建档快照；没有 ⇒ undefined ⇒ 不动老会话）
   */
  private gateSetup(
    setup?: (agentCtx: Context) => Promise<void> | void,
    plan?: SlimRuntimeConfig,
  ): ((agentCtx: Context) => Promise<void>) | undefined {
    if (!setup) return undefined;
    return async (agentCtx: Context) => {
      if (plan) {
        try { this.slimPlans.set(agentCtx as object, plan); } catch { /* ignore */ }
      }
      await setup(agentCtx);
    };
  }

  /** 实例标识（appId || ns）—— 与 settings-host / sessionPromptFileOf 同口径（复审 Major 2） */
  private slimInstId(): { appId?: string; ns?: string } {
    return { appId: String(this.config.appId ?? ''), ns: this.settingsNs };
  }
  /** 全局 toolSlim 配置（QQ 机器人设置页）；env DSH_QQBOT_TOOL_SLIM=1 兜底开 */
  private globalSlimConfig(): SlimRuntimeConfig {
    const g = this.config.toolSlim as { enabled?: boolean; tone?: string; toneScope?: string; injectBaseTone?: boolean } | undefined;
    const envOn = process.env.DSH_QQBOT_TOOL_SLIM === '1';
    return {
      enabled: g?.enabled === true || envOn,
      tone: isSlimTone(g?.tone) ? (g!.tone as SlimTone) : 'minimal',
      toneScope: g?.toneScope === 'full' ? 'full' : 'guidance',
      injectBaseTone: g?.injectBaseTone !== false,
    };
  }

  /** 单会话选择（dock 单会话设置）。无记录 / 读失败 ⇒ undefined = 跟随全局 */
  private slimChoiceOf(sessionKey: string): SlimRuntimeConfig | undefined {
    try {
      const file = slimChoiceFile(this.resolveDataRootSmart(), this.slimInstId());
      if (!file) return undefined;
      const c = getSlimChoice(file, sessionKey);
      if (!c) return undefined;
      return { enabled: c.enabled !== false, tone: c.tone, toneScope: c.toneScope, injectBaseTone: c.injectBaseTone };
    } catch { return undefined; }
  }

  /** 新会话生效配置：单会话选择 > 全局；enabled=false ⇒ undefined（不挂） */
  private resolveSlimPlan(sessionKey: string): SlimRuntimeConfig | undefined {
    const eff = this.slimChoiceOf(sessionKey) ?? this.globalSlimConfig();
    return eff.enabled ? eff : undefined;
  }

  /**
   * resume 的建档快照（没有 ⇒ undefined ⇒ 老会话不动；有 ⇒ 按当年快照续挂，不改缓存）。
   * allowLegacy=false 时**不查老共享单文件**（复审修：跨实例 hubSessionId 不能拿别实例的绑定）。
   */
  private slimBindingOf(sessionId: string, allowLegacy = true): (SlimRuntimeConfig & { presetId?: string }) | undefined {
    try {
      const root = this.resolveDataRootSmart();
      const r = readSlimBinding(
        slimSessionFile(root, this.slimInstId()),
        sessionId,
        allowLegacy ? slimLegacySessionFile(root) : undefined,
      );
      if (r.status === 'error') {
        this.logger.warn?.(`im-qqbot: [slim] 读建档快照失败（按未绑定恢复，会话照常）：${sessionId}`);
        return undefined;
      }
      if (r.status !== 'found') return undefined;
      const b = r.binding;
      return { enabled: true, tone: b.tone, toneScope: b.toneScope, injectBaseTone: b.injectBaseTone, ...(b.presetId !== undefined ? { presetId: b.presetId } : {}) };
    } catch { return undefined; }
  }

  /** 新建会话且要挂精简 ⇒ 落盘记一笔（空闲回收 / 重启后 resume 据此续挂） */
  private lockSlimSession(sessionId: string, plan: SlimRuntimeConfig, presetId?: string): boolean {
    if (!sessionId) return false;
    try {
      if (!markSlimSession(slimSessionFile(this.resolveDataRootSmart(), this.slimInstId()), sessionId, {
        tone: plan.tone, toneScope: plan.toneScope, injectBaseTone: plan.injectBaseTone !== false,
        ...(presetId !== undefined ? { presetId } : {}),
      })) {
        this.logger.warn?.(`im-qqbot: [slim] 会话精简快照落盘失败(影响重启后 resume): ${sessionId}`);
        return false;
      }
      return true;
    } catch (e) {
      this.logger.warn?.(`im-qqbot: [slim] 会话精简快照异常: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * 复审修（CodeRabbit）：快照落盘失败 ⇒ 立刻把这会话的 slim 撤掉（slimPlans 删 + 拆 already-挂的 L1/L2/L3）。
   * 在发出第一条 LLM 请求之前就退回原版工具表 ⇒ 既零缓存打穿，又保证「磁盘没锁上 = 不算启用」。
   */
  private rollbackSlim(agent: unknown): void {
    const ctx = (agent as { ctx?: unknown } | null)?.ctx ?? agent;
    if (!ctx || typeof ctx !== 'object') return;
    this.slimPlans.delete(ctx as object);
    this.refreshToolSlim(ctx);
  }

  /** 刷新工具精简（先拆旧的 → 再按本 session 的 plan 重挂；无 plan ⇒ 只拆不挂） */
  private refreshToolSlim(agentCtx: unknown): void {
    if (!agentCtx || typeof agentCtx !== 'object') return;
    const prev = this.slimDisposers.get(agentCtx as object);
    if (prev) {
      this.slimDisposers.delete(agentCtx as object);
      try { prev(); } catch { /* 旧句柄已失效 */ }
    }
    const plan = this.slimPlans.get(agentCtx as object);
    if (!plan) return;
    try {
      const dispose = applyToolSlim(agentCtx as never, {
        logger: {
          info: (m: string) => this.logger.info('im-qqbot: ' + m),
          warn: (m: string) => this.logger.warn?.('im-qqbot: ' + m),
        },
        tone: plan.tone,
        toneScope: plan.toneScope,
        injectBaseTone: plan.injectBaseTone,
      });
      this.slimDisposers.set(agentCtx as object, dispose);
      diagSm('tool-slim 已挂载');
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      this.logger.warn?.(`im-qqbot: [slim] 挂载失败(跳过): ${m}`);
      diagSm(`tool-slim 挂载失败: ${m}`);
    }
  }

  /** 列出宿主可用 agent presets(供 /presets 命令; 失败返回空) */
  async listPresets(): Promise<Array<{ id: string; name?: string; broken?: boolean }>> {
    try {
      const presets = this.ctx.get('agentPresets') as {
        list?: () => Promise<Array<{ id: string; name?: string; broken?: boolean }>>;
      } | undefined;
      if (!presets || typeof presets.list !== 'function') return [];
      return await presets.list();
    } catch {
      return [];
    }
  }

  /** 校验 preset id 是否存在(供 /new <id>; 未知/损坏返回 false) */
  async hasPreset(id: string): Promise<boolean> {
    const list = await this.listPresets();
    return list.some((p) => p.id === id && !p.broken);
  }

  // ── 宿主权限档位(permissionPresets)桥接(2026-09-08, QQ 里切权限) ──

  private permissionPresetsService(): { names?: string[]; optionOf?: (n: string) => { value: string; name: string; description?: string }; current?: (s: unknown) => string; set?: (s: unknown, n: string) => void } | undefined {
    try {
      return this.ctx.get('permissionPresets') as ReturnType<SessionManager['permissionPresetsService']>;
    } catch {
      return undefined;
    }
  }

  /** 列出宿主权限档(如 workspace-write / danger-full-access / read-only) */
  async listPermissionPresets(): Promise<Array<{ value: string; name: string; description?: string }>> {
    const svc = this.permissionPresetsService();
    if (!svc || !Array.isArray(svc.names) || typeof svc.optionOf !== 'function') return [];
    return svc.names.map((n) => svc.optionOf!(n));
  }

  /** 当前会话权限档名 */
  currentPermissionPreset(scope: ChatScope, peerId: string): string {
    const svc = this.permissionPresetsService();
    if (!svc || typeof svc.current !== 'function') return '';
    const rec = this.sessions.get(this.sessionKey(scope, peerId));
    if (!rec) return '';
    try { return svc.current((rec.agent as { session?: unknown }).session); } catch { return ''; }
  }

  /** 切权限档: 校验名字 → svc.set(session, name) */
  async switchPermissionPreset(scope: ChatScope, peerId: string, name: string): Promise<{ ok: boolean; msg: string }> {
    const svc = this.permissionPresetsService();
    if (!svc || typeof svc.set !== 'function') {
      return { ok: false, msg: '宿主未提供 permissionPresets 服务(需装配 dsh-permission-presets)' };
    }
    const list = await this.listPermissionPresets();
    const hit = list.find((p) => p.value === name);
    if (!hit) {
      const lines = [`未知权限档「${name}」— 可用:`];
      for (const p of list) lines.push(`- ${p.value}${p.name && p.name !== p.value ? `(${p.name})` : ''}${p.description ? ` — ${p.description}` : ''}`);
      return { ok: false, msg: lines.join('\n') };
    }
    const rec = this.sessions.get(this.sessionKey(scope, peerId));
    if (!rec) return { ok: false, msg: '当前没有活跃会话, 请先聊一句再切' };
    try {
      svc.set((rec.agent as { session?: unknown }).session, name);
      this.logger.info(`[permission] 权限档 → ${name} (${scope}:${peerId})`);
      return { ok: true, msg: `✅ 权限档已切换: **${hit.name ?? name}**${hit.description ? `\n${hit.description}` : ''}` };
    } catch (err) {
      return { ok: false, msg: `切换失败: ${err instanceof Error ? err.message : String(err)}` };
    }
  }


  /** fork 当前会话 → 新 childId; inherit=true 用旧历史做 seed(切模型), false 全新空档; 失败降级 dispose */
  private async forkCurrentSession(
    key: string,
    record: SessionRecord,
    route: ModelRoute | undefined,
    inherit: boolean,
    presetOverride?: string,
  ): Promise<
    | { status: 'committed'; inheritedHistory: boolean; archiveRequested: boolean }
    | { status: 'superseded' }
    | { status: 'degraded'; sessionId: string }
    | { status: 'route-failed' }
  > {
    const myEpoch = this.bumpEpoch(key);
    const startRouteEpoch = this.routeEpoch.get(key) ?? 0;
    const oldAgent = record.agent;
    const oldHandle = record.handle;
    const forkStartSessionId = String(record.sessionId ?? '');
    const degradeTargetSid = this.currentSessionId(key);
    const childId = SessionId(randomUUID());

    /** 校验原记录是否已被并发胜出方替换或被后续原地路由写入取代（允许先完成者胜出，同时防迟到分叉盖掉后来的原地切换） */
    const isAlreadyReplaced = (): boolean => (
      this.sessions.get(key) !== record
      || String(record.sessionId ?? '') !== forkStartSessionId
      || (this.routeEpoch.get(key) ?? 0) !== startRouteEpoch
    );
    /** 校验是否已失去清理权限（用于失败降级前同步阻断：既含已被替换/原地更新，也含更新分叉已在途） */
    const isSupersededForDispose = (): boolean => (
      this.sessionEpoch.get(key) !== myEpoch
      || isAlreadyReplaced()
    );

    const wasAdoptedAtForkStart = record.adopted === true;
    const degradeToDispose = async (reason: string): Promise<{ status: 'superseded' } | { status: 'degraded'; sessionId: string }> => {
      // ★ 2026-12-17（Gemini Major #1 + CodeRabbit）：删除/取消/释放之前**同步**校验所有权，
      //   避免异步 observeSession/data.fork/createFromData 失败时误杀已抢先提交的新会话！
      if (isSupersededForDispose()) {
        this.logger.warn(`${reason}（已被并发换代取代，跳过清理）`);
        return { status: 'superseded' };
      }
      this.logger.warn(reason);
      this.sessions.delete(key);
      // 若旧记录是借用自 Web/外部的活 Agent，降级时仅摘除本地记录，绝不取消/释放外部会话
      if (!wasAdoptedAtForkStart) {
        try { oldAgent.cancel({ kind: 'user' }); } catch { /* ignore */ }
        await oldHandle.dispose().catch(() => {});
      }
      // ★ 2026-12-06（CodeRabbit 第六轮 Minor）：await dispose 期间若已有新会话重建/换代，
      //   判定为 superseded，绝不把旧请求的偏好写进新会话。
      if (this.sessionEpoch.get(key) !== myEpoch || this.sessions.has(key) || this.currentSessionId(key) !== degradeTargetSid) {
        return { status: 'superseded' };
      }
      // ★ 2026-12-17（CodeRabbit Architecture #2）：用户明确选「全新空会话（inherit=false）」时，
      //   降级也不能把新模型绑定回旧会话 ID（否则下次恢复旧档会把旧历史喂给新服务商）⇒ 轮换新 childId！
      let finalSid = degradeTargetSid;
      if (!inherit) {
        this.bumpEpoch(key);
        this.modelResolver.setSessionId(key, childId);
        finalSid = childId;
        if (promotedPreset && composed.agentPreset) {
          try {
            this.modelResolver.setSessionPreset(key, composed.agentPreset);
            if (presetOverride || (pendingPreset && this.modelResolver.getPendingPreset(key) === pendingPreset)) {
              this.modelResolver.clearPendingPreset(key);
            }
          } catch { /* ignore */ }
        }
      } else if (presetOverride && composed.agentPreset) {
        try {
          this.modelResolver.setSessionPreset(key, composed.agentPreset);
          this.modelResolver.clearPendingPreset(key);
        } catch { /* ignore */ }
      }
      return { status: 'degraded', sessionId: finalSid };
    };

    const sessionsService = this.getSessionsService();
    // 仅在「全新会话（inherit=false）」或显式传入 presetOverride 时消费 pendingPreset；
    // 继承历史切模型（inherit=true 且未指定 presetOverride）沿用当前会话 preset，不动待生效预约。
    const pendingPreset = (!inherit && !presetOverride) ? this.modelResolver.getPendingPreset(key) : undefined;
    const promotedPreset = presetOverride ?? pendingPreset;
    const composed = await this.composePreset(promotedPreset ?? this.effectivePreset(key));
    if (isAlreadyReplaced()) {
      this.logger.warn(`fork 在 composePreset 期间已被并发替换，提前放弃: key=${key}`);
      return { status: 'superseded' };
    }
    const slimPlan = this.resolveSlimPlan(key);
    const targetCwd = absCwdOf(this.config.cwd) || process.cwd();

    let created: DshAgentHandle | undefined;
    let inheritedHistory = false;

    if (inherit) {
      // ① DSH 0.3 正统分叉路径：sessionQuery.observeSession({ projectionMode: 'none' })
      //    → persistedEventCount 截断 + latestCompletedPrefixBoundary
      //    → observed.data.fork(childId, { at, meta }) → agents.createFromData
      //    （DSH 0.3 的 ctx.get('sessions') 已移除 .fork()，旧路必抛错导致换模型永远降级不 fork）
      const sessionQuery = (() => {
        try {
          return this.ctx.get('sessionQuery') as {
            observeSession?: (
              id: string,
              options?: { projectionMode?: 'all' | 'none' },
            ) => Promise<{
              events?: readonly { seq?: number; type?: string; surfaceOp?: string }[];
              persistedEventCount?: number;
              data?: {
                persistedEventCount?: number;
                fork?: (cid: string, opts: { at: number; meta?: Record<string, unknown> }) => Promise<unknown>;
              };
              [Symbol.dispose]?: () => void;
            }>;
          } | undefined;
        } catch {
          return undefined;
        }
      })();
      if (typeof sessionQuery?.observeSession !== 'function' || typeof this.agents.createFromData !== 'function') {
        return degradeToDispose(`fork unavailable (DSH 0.4+ sessionQuery.observeSession/agents.createFromData missing), fallback to dispose: key=${key}`);
      }
      try {
        // 若宿主暴露了 flush，先刷盘减少未落盘尾部事件；失败记 debug 并继续观察
        const flushable = sessionsService as unknown as { flush?: (s: unknown) => Promise<void> } | undefined;
        if (typeof flushable?.flush === 'function') {
          await flushable.flush(oldAgent.session).catch((err: unknown) => {
            this.logger.debug?.(`fork: flush(session) 失败（继续 observe）: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
        if (isAlreadyReplaced()) return { status: 'superseded' };
        const observed = await sessionQuery.observeSession(forkStartSessionId, { projectionMode: 'none' });
        try {
          if (isAlreadyReplaced()) return { status: 'superseded' };
          const rawPersisted = Number.isFinite(observed.persistedEventCount)
            ? observed.persistedEventCount
            : (Number.isFinite(observed.data?.persistedEventCount) ? observed.data?.persistedEventCount : undefined);
          const persistedCount = rawPersisted !== undefined ? Math.max(0, Math.floor(rawPersisted)) : undefined;
          const persistedEvents = persistedCount !== undefined
            ? observed.events?.slice(0, persistedCount)
            : observed.events;
          const boundary = latestCompletedPrefixBoundary(persistedEvents);

          if (boundary !== undefined && typeof observed.data?.fork === 'function') {
            // 普通 fork 省略 parentSession（仅 subagent/side/rewind 使用，避免被 deep-ptc 等插件误判成子 Agent）
            const childData = await observed.data.fork(childId, {
              at: boundary,
              meta: {
                cwd: targetCwd,
                ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
              },
            });
            const disposeChildData = () => {
              try {
                const disposable = childData as { [Symbol.dispose]?: () => void; dispose?: () => void } | undefined;
                if (typeof disposable?.[Symbol.dispose] === 'function') disposable[Symbol.dispose]!();
                else disposable?.dispose?.();
              } catch { /* ignore */ }
            };
            if (isAlreadyReplaced()) {
              disposeChildData();
              return { status: 'superseded' };
            }
            try {
              created = await this.agents.createFromData(childData, {
                ...(route ? { agentOptions: this.toAgentOptions(route) } : {}),
                ...(composed.setup ? { setup: this.gateSetup(composed.setup, slimPlan) } : {}),
              });
            } catch (createErr) {
              disposeChildData();
              throw createErr;
            }
            inheritedHistory = true;
          } else if (boundary !== undefined) {
            // 有已完成历史，但 observed.data.fork 缺失 ⇒ 绝不静默清空历史，直接降级由上层处理
            return degradeToDispose(
              `fork: observed.data.fork 不可用（type=${typeof observed.data?.fork}, boundary=${boundary}），拒绝静默清历史 key=${key}`,
            );
          } else {
            // 确无已完成回合（空会话 / 首轮尚未结束）→ 新建全新空白子会话，并如实标记 inheritedHistory = false
            this.logger.warn(
              `fork: 当前会话尚无已落盘的已完成回合（events=${observed.events?.length ?? 0}, persisted=${persistedCount ?? 'all'}），改建全新空白子会话 key=${key} child=${childId}`,
            );
            created = await this.agents.create({
              sessionId: childId,
              meta: {
                cwd: targetCwd,
                ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
              },
              ...(route ? { agentOptions: this.toAgentOptions(route) } : {}),
              ...(composed.setup ? { setup: this.gateSetup(composed.setup, slimPlan) } : {}),
            });
            inheritedHistory = false;
          }
        } finally {
          try { observed[Symbol.dispose]?.(); } catch { /* ignore */ }
        }
      } catch (err) {
        return degradeToDispose(`DSH 0.4 fork failed, fallback to dispose: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      // inherit === false（/new 全新空档或 mode='fresh'）：不依赖 sessions.fork，但仍需 sessions 服务就绪
      if (!sessionsService) {
        return degradeToDispose(`fork unavailable, fallback to dispose: key=${key}`);
      }
      created = await this.agents.create({
        sessionId: childId,
        meta: {
          cwd: targetCwd,
          ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
        },
        ...(route ? { agentOptions: this.toAgentOptions(route) } : {}),
        ...(composed.setup ? { setup: this.gateSetup(composed.setup, slimPlan) } : {}),
      });
    }

    if (!created) {
      return degradeToDispose(`fork produced no agent handle, fallback to dispose: key=${key}`);
    }

    // ★ 2026-12-06（CodeRabbit Minor）+ 2026-12-17（原地切换提交顺序）：**写回前做身份与路由代次校验**。
    if (isAlreadyReplaced()) {
      this.logger.warn(`fork 已被并发替换或原地路由更新取代，丢弃本次结果: key=${key} child=${childId}（当前=${String(record.sessionId ?? '')}）`);
      try { created.agent.cancel({ kind: 'user' }); } catch { /* ignore */ }
      await created.dispose().catch(() => {});
      return { status: 'superseded' };
    }

    // ★ 2026-12-17（DSH 0.3 关键修复 + CodeRabbit）：fork 继承的历史里可能带有旧会话的 `model/select` 事件，
    //   宿主读取模型时会话记录优先于 `agentOptions` ⇒ 必须显式调一次 `applyModelRoute` 把新路由写进子会话记录！
    //   只要宿主提供受控选型接口（current + select，口径与 applyModelRoute 一致）且写入路由失败，
    //   无论 inheritedHistory 是否为真，都绝不提交不匹配路由的子会话，直接释放子会话并保持父会话不变。
    if (route) {
      const childModel = (created.agent as { model?: { current?: unknown; select?: unknown } }).model;
      const hasControlledModel = typeof childModel?.current === 'function' && typeof childModel?.select === 'function';
      const routed = this.applyModelRoute(created.agent, route, inheritedHistory ? 'fork' : 'fresh');
      if (!routed && hasControlledModel) {
        this.logger.warn(`fork: 子会话模型路由写入失败，释放子会话并保留父会话 key=${key} child=${childId}`);
        try { created.agent.cancel({ kind: 'user' }); } catch { /* ignore */ }
        await created.dispose().catch(() => {});
        return { status: 'route-failed' };
      }
    }

    this.bumpEpoch(key);
    this.modelResolver.setSessionId(key, childId);
    // ★ 2026-12-06（CodeRabbit 第九轮 Minor）：显式人格偏好或消费的 pendingPreset 仅在解析成功并应用后才同步提交，
    //   且仅清除仍等于本次消费值的待生效预约（避免覆盖 fork 期间新写入的其他预约）。
    if (promotedPreset && composed.agentPreset) {
      try {
        this.modelResolver.setSessionPreset(key, composed.agentPreset);
        if (presetOverride || (pendingPreset && this.modelResolver.getPendingPreset(key) === pendingPreset)) {
          this.modelResolver.clearPendingPreset(key);
        }
      } catch { /* ignore */ }
    }

    // ★ 2026-11-15（CodeRabbit）：**在 await 之后、替换记录之前**读旧 id。
    const preForkSessionId = String(record.sessionId ?? '');

    const committedOldHandle = record.handle;
    const committedOldWasAdopted = record.adopted === true;
    record.sessionId = childId;
    record.agent = created.agent;
    record.handle = created;
    record.adopted = false;
    record.agentPreset = composed.agentPreset;
    record.lastActivity = Date.now();
    // 推进换档代次并退役旧 sessionId，彻底阻断旧会话迟到写入
    const retiredForkSid = preForkSessionId && preForkSessionId !== childId ? preForkSessionId : undefined;
    this.lifecycleGate.bumpResetGen(key, retiredForkSid);
    if (retiredForkSid) {
      try { this.getDeliveryJournal().dropBySession(retiredForkSid, 'session-retired'); } catch { /* ignore */ }
    }
    // ★ 复审修（反重力 Minor）：建档挪到身份校验通过、记录提交之后（被 superseded 的 fork 不留孤儿记录）
    if (slimPlan && composed.setup && !this.lockSlimSession(childId, slimPlan, composed.agentPreset ?? '')) this.rollbackSlim(created.agent);
    resetTurnState(record, { keepOrigin: true });

    // ★★ 2026-11-25：/bot-new 换 agent 也不经 claimed/pre-step ⇒ 补一次 scoped 注册。
    try { this.syncScopedToolsOnClaim(created.agent); } catch { /* ignore */ }

    void committedOldHandle.dispose().catch(() => {});
    void attachSessionToWorkspaceWithRetry(this.ctx, this.config.cwd, childId, this.logger, {
      isStale: () => {
        const rec = this.sessions.get(key);
        if (!rec) return true;
        return String(rec.sessionId ?? '') !== childId;
      },
    });
    // ★ 2026-11-15（群友提的补丁）：新档建好后，把**被取代的旧档**收进「已归档」，
    //   开关 `archiveOnNewSession` 默认开，关掉就恢复原行为。
    //   若旧档是借用自 Web/外部的活 Agent，严禁传 stopActivity: true（避免群友 /new 强停外部 Web 会话活动）。
    const archiveRequested = Boolean(preForkSessionId && preForkSessionId !== childId && this.config.archiveOnNewSession !== false);
    if (archiveRequested) {
      void archiveSessionDurably(this.ctx, preForkSessionId, this.logger, {
        stopActivity: !committedOldWasAdopted,
      });
    }
    // ★ C4：不继承历史的新会话换代时，清掉属于旧会话的压缩登记与摘要残留
    if (!inheritedHistory && preForkSessionId) {
      try {
        const drFork = this.resolveDataRootSmart();
        if (drFork) clearSessionCompactArtifacts(drFork, key, preForkSessionId);
      } catch { /* ignore */ }
    }
    this.logger.info(`forked session: key=${key} → ${childId} ${inheritedHistory ? '(继承历史)' : '(全新空档, 旧会话存档为 parent)'} route=${route ? `${route.provider}/${route.model}` : 'session-own'}`);
    return { status: 'committed', inheritedHistory, archiveRequested };
  }

  clearModelOverride(scope: ChatScope, peerId: string): void {
    const key = this.sessionKey(scope, peerId);
    const rec = this.sessions.get(key);
    const sid = rec?.sessionId ?? this.currentSessionId(key);
    this.modelResolver.clearOverride(key, sid);
    this.modelResolver.clearSessionId(key);
  }

  async listAvailableModels(): Promise<ModelEntry[]> {
    return this.modelResolver.listModels();
  }

  listProviders(): string[] {
    return this.modelResolver.listProviders();
  }

  // ── 会话状态 / 统计 ──

  getSessionRecord(scope: ChatScope, peerId: string): SessionRecord | undefined {
    return this.sessions.get(this.sessionKey(scope, peerId));
  }

  getStatus(scope: ChatScope, peerId: string): SessionStatus {
    const record = this.getSessionRecord(scope, peerId);
    const route = this.getEffectiveModel(scope, peerId);
    const nextPreset = this.getPendingPreset(scope, peerId);

    return {
      active: !!record,
      sessionId: record?.sessionId,
      provider: route?.provider,
      model: route?.model,
      preset: record?.agentPreset,
      ...(nextPreset ? { nextPreset } : {}),
      lastActivity: record?.lastActivity,
      messageCount: this.countMessages(record),
    };
  }

  getTokenUsage(scope: ChatScope, peerId: string): TokenUsageStats {
    const record = this.getSessionRecord(scope, peerId);
    const stats: TokenUsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    const events = record?.agent.session.events;
    if (!events) return stats;

    for (const event of events) {
      if (event.type !== 'assistant/message' || !event.usage) continue;
      stats.input += event.usage.input ?? 0;
      stats.output += event.usage.output ?? 0;
      stats.cacheRead += event.usage.cacheRead ?? 0;
      stats.cacheWrite += event.usage.cacheWrite ?? 0;
    }

    return stats;
  }

  exportMarkdown(scope: ChatScope, peerId: string): string {
    const record = this.getSessionRecord(scope, peerId);
    if (!record) return '';

    const events = record.agent.session.events;
    if (!events || events.length === 0) return '';

    const lines: string[] = [`# QQ 会话导出\n`, `> session: ${record.sessionId}\n`];

    for (const event of events) {
      if (event.type === 'user/message') {
        const text = extractMessageText(event.message);
        if (text) lines.push(`## 用户\n\n${text}\n`);
      } else if (event.type === 'assistant/message') {
        const text = extractMessageText(event.message);
        if (text) lines.push(`## 助手\n\n${text}\n`);
      }
    }

    return lines.join('\n');
  }

  private countMessages(record: SessionRecord | undefined): number {
    const events = record?.agent.session.events;
    if (!events) return 0;

    let count = 0;
    for (const event of events) {
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        count += 1;
      }
    }
    return count;
  }

  // ── Session 生命周期管理 ──

  private sessionKey(scope: ChatScope, peerId: string): string {
    if (this.platform === 'qq') {
      return `qqbot:${this.config.appId}:${scope}:${peerId}`;
    }
    return `im:${this.platform}:${this.config.appId}:${scope}:${peerId}`;
  }

  /** 对外暴露与存储口径完全一致的会话键（供 /status 回显与跨平台工具复用） */
  public sessionKeyForPeer(scope: ChatScope, peerId: string): string {
    return this.sessionKey(scope, peerId);
  }

  /** 判断某 DSH sessionId 是否归属本实例（同时覆盖内存活跃表与持久化 PrefsStore，防空闲回收/重启后漏判） */
  public hasKnownSessionId(sid: string): boolean {
    const want = String(sid ?? '').trim();
    if (!want) return false;
    if (this.findBySessionId(want)) return true;
    return this.sessionKeyOfSession(want) !== '';
  }

  /** 解析 QQ (`qqbot:<appId>:<scope>:<peerId>`) 或官方 IM (`im:<platform>:<appId>:<scope>:<peerId>`) 会话键 */
  private static parseAnySessionKey(sk: string): { platform: string; appId: string; scope: ChatScope; peerId: string } | undefined {
    const mQq = /^qqbot:([^:]*):(group|c2c):(.+)$/.exec(sk);
    if (mQq) {
      return { platform: 'qq', appId: String(mQq[1] ?? ''), scope: mQq[2] as ChatScope, peerId: String(mQq[3] ?? '') };
    }
    const mIm = /^im:([^:]+):([^:]*):(group|c2c):(.+)$/.exec(sk);
    if (mIm) {
      return {
        platform: String(mIm[1] ?? '').trim().toLowerCase(),
        appId: String(mIm[2] ?? ''),
        scope: mIm[3] as ChatScope,
        peerId: String(mIm[4] ?? ''),
      };
    }
    return undefined;
  }

  /**
   * 由 DSH 会话 id 反查**本实例**的通道 sessionKey（严格校验 platform + appId 归属）。
   *
   * ⚠️ 为什么不直接用 `modelResolver.findKeyBySessionIdOrDerived()` 的裸结果
   *   （CodeRabbit 2026-11-28 · Major）：
   *   `model-prefs.json` 是**全实例共享**的一份文件（`~/.dsh-qqbot/` 或 `$DSH_HOME` 下）。
   *   多开实例时里面同时躺着**别的实例**的 key，而**同一个群里两个 bot 的 `scope:peerId`
   *   完全一样、只有 appId 不同** ⇒ 光比对尾巴根本分不出是谁的。
   *   偏偏这个 sk 会被拿去给 agent 挂/摘通道工具（`syncScopedToolsOnClaim`）——
   *   那就是在**改别人 agent ctx 上的注册**（实例 B 的 groupAdmin 关着，就能把实例 A
   *   已注册的 `qq_group_admin` 撤掉；B 的上下文工具开关也会盖掉 A 的状态）。
   *   所以必须在拿到 key 之后按 platform + appId 卡一道，而不是把「反查命中」当成「归属确认」。
   *
   * 换号 / 迁移（历史 key 是旧 appId 前缀）：**优先挑当前 appId 的那条**（把 `cur` 传给反查，
   *   见方法体注释）。只有当文件里**只剩旧 appId 的 key** 时才不接受 —— 那种情况退化成旧行为
   *   （判不出是本实例会话），不会误伤到别人的 agent。
   *   ⚠️ appId 只区分"不同 bot 号"：**同号多开**（同一凭据复制两个 profile 且共享 dataRoot）
   *   仍需要靠 dataRoot 隔离，这一道校验帮不上忙。
   *
   * @returns sessionKey；`''` 表示"不是本实例的会话"或"查不到"
   */
  private sessionKeyOfSession(sid: string): string {
    const cur = String((this.config as { appId?: string }).appId ?? '');
    const myPlatform = this.platform;
    let sk = '';
    try { sk = String(this.modelResolver.findKeyBySessionIdOrDerived(sid, cur) ?? ''); } catch { return ''; }
    if (!sk) return '';
    const parsed = SessionManager.parseAnySessionKey(sk);
    if (!parsed) return '';
    if (parsed.platform !== myPlatform) return '';
    // 没配 appId 的部署（本地自测）无从校验 ⇒ 放行，否则整个功能都废掉
    if (!cur) return sk;
    if (parsed.appId === cur) return sk;
    this.logger?.debug?.(`[session-key] 忽略非本实例 appId 的 key: ${sk} (本实例=${myPlatform}:${cur})`);
    return '';
  }

  /**
   * 这个会话是不是**别的实例**的通道会话（反查到了 key，但 platform/appId 不属于本实例）。
   *
   * ⚠️ 必须和「反查不到」区分开（CodeRabbit 2026-11-28 · Major）：
   *   - **反查不到** → 未绑定的纯 web 会话，走**全局** contextless 设置（原行为，保留）；
   *   - **别的实例的** → **一律不处理**，否则会拿本实例的全局窗口去裁剪别人的历史（不可逆）。
   *   两者合并成同一个空串就会出这个事故。
   */
  private isForeignSession(sid: string): boolean {
    const want = String(sid ?? '').trim();
    if (!want) return false;
    // ★ B3 防线：先查同进程内其他 SessionManager（内存活跃表 + 持久化归属索引），
    //   避免多实例共享、空闲回收或宿主重启恢复后查空并误当成「未绑定纯 Web 会话」裁剪历史。
    try {
      for (const other of managersOf()) {
        if (!other || other === this) continue;
        if (typeof other.hasKnownSessionId === 'function' && other.hasKnownSessionId(want)) {
          return true;
        }
        if (typeof other.findBySessionId === 'function' && other.findBySessionId(want)) {
          return true;
        }
      }
    } catch { /* ignore */ }
    const cur = String((this.config as { appId?: string }).appId ?? '');
    const myPlatform = this.platform;
    if (!cur && myPlatform === 'qq') return false;
    let sk = '';
    try { sk = String(this.modelResolver.findKeyBySessionIdOrDerived(want, cur) ?? ''); } catch { return false; }
    if (!sk) return false;
    const parsed = SessionManager.parseAnySessionKey(sk);
    if (!parsed) return false;
    if (parsed.platform !== myPlatform) return true;
    return cur ? parsed.appId !== cur : false;
  }

  /**
   * 给某个 agent 算「本实例的扩展工具 tag」—— **外实例一律返回空串**。
   *
   * `applyExtToolVisibility` 收到空 tag 时**不注册**（零泄漏），所以这是最安全的统一出口：
   * "归不归本实例的 cwd" 交给调用方判，"这个 agent 是不是别人的会话"由这里判。
   *
   * ⚠️ 为什么**每个入口都要过这一道**（CodeRabbit 2026-11-28 · Major）：
   *   `nsForCwd()` 只看 cwd —— 两个实例同 cwd 时它一样返回 true ⇒ 会把**本实例的 tag**
   *   注册进**别人 agent 的 ctx**（A 的会话里冒出 B 的工具，一执行就"通道未就绪"）。
   *   而 `applyExtToolVisibility` 内部是**先撤销再注册** ⇒ B 进来就把 A 的工具顶掉。
   *   只在 `agent/inbox/claimed` 挡是不够的：`agent/created` 和 `pre-step` 同样会注册，
   *   少堵一个就漏一个窗口。
   */
  private extTagFor(agentLike: unknown, fallbackTag: string): string {
    if (!fallbackTag) return '';
    const sid = String((agentLike as { session?: { id?: string } } | undefined)?.session?.id ?? '');
    if (!sid) return fallbackTag;          // 拿不到会话 id（旧宿主）⇒ 保持原行为
    return this.isForeignSession(sid) ? '' : fallbackTag;
  }

  private deriveSessionId(sessionKey: string): string {
    // ★ 2026-11-28：公式与 `prefs-store` 的**反查**（`findKeyBySessionIdOrDerived`）共用一份
    //   （`shared/utils` 的 `deriveSessionIdFromKey`）—— 两边必须算得一模一样，
    //   否则普通建档的 QQ 会话永远反查不到。
    return deriveSessionIdFromKey(sessionKey);
  }

  private currentSessionId(sessionKey: string): string {
    return this.modelResolver.getSessionId(sessionKey) ?? this.deriveSessionId(sessionKey);
  }

  private async composePreset(presetId?: string): Promise<PresetComposition> {
    let presets: AgentPresetsLike | undefined;
    try {
      presets = this.ctx.get('agentPresets') as AgentPresetsLike | undefined;
    } catch {
      // agentPresets 服务未注入，降级跳过
    }

    // 通道级装配(与 preset 无关)：QQ 会话创建时 provide qqChannel 供通道工具 execute 解析。
    // 工具永久挂载(2026-09-06 主人定): QQ 会话创建/恢复的 setup 事务内一律把 channel-tools 注册到
    //   agentCtx(own 层, 幂等) → 新会话即刻带工具、重启 resume 也带; 不再依赖 preset 声明
    //   (任意预设走 QQ 都可用, preset 文件零改动; 账号页预设过滤已放开)。
    //   standing 层若与 preset 自带装配并存, channel-tools 内部幂等跳过重复, 无副作用。
    //   安全: setup 只由 QQ 会话管理器(getOrCreate/create/resume)执行, 纯 web 会话不经过 → 不挂。
    const provideChannel =
      this.channelSender === undefined
        ? undefined
        : (agentCtx: Context) => {
            try {
              (agentCtx as { provide?: (n: string, v: unknown) => unknown }).provide?.('qqChannel', {
                manager: this,
                sender: this.channelSender as QQBotSender,
              });
            } catch { /* ignore */ }
          };
    const registerOnAgentCtx =
      this.channelSender === undefined
        ? undefined
        : async (agentCtx: Context) => {
            if ((agentCtx as unknown as { [k: symbol]: unknown })[CTX_TOOLS_READY] === true) {
              diagSm('agentCtx 注册跳过(已装载过)');
              return;
            }
            try {
              await mountChannelTools(agentCtx as never, { dataRoot: this.resolveDataRootSmart(), cwd: String(this.config.cwd ?? ''), config: this.config });
              (agentCtx as unknown as { [k: symbol]: unknown })[CTX_TOOLS_READY] = true;
              this.logger.info('im-qqbot: 通道工具已注册到 agentCtx(send_media/recall_message/list_stickers)');
              diagSm('agentCtx 注册完成(mountChannelTools 正常返回)');
              // ── 需求 A · POC：工具 Schema + guidance 精简（默认关；DSH_QQBOT_TOOL_SLIM=1 才开）──
              //   在 mountChannelTools 之后挂：此时 getAll() 已含通道工具，且 restrict 已生效。
              //   ★ 复审修（CodeRabbit Major）：disposer 按 agentCtx 存下来（不能丢弃）——
              //     switchPreset 的 recompose 后要 refreshToolSlim：先拆旧再重包。
              this.refreshToolSlim(agentCtx);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              this.logger.warn?.(`im-qqbot: 装载通道工具失败(跳过): ${msg}`);
              diagSm(`agentCtx 注册异常: ${msg}`);
            }
          };
    const channelSetup = (agentCtx: Context) => (async () => {
      provideChannel?.(agentCtx);
      // 守则/身份 context 注册已移至 ensureGroupRules(每次消息自愈钩子, 幂等)。
      // QQ 工具: setup 事务(create/resume 都执行)内无条件注册到 agentCtx own 层(幂等)——
      // 有 presets 也注册(此前只 provide、留给 preset 装配; 2026-09-06 改为永久挂载)。
      await registerOnAgentCtx?.(agentCtx);
    })();

    if (!presets) return channelSetup ? { setup: channelSetup } : {};

    try {
      const resolved = await presets.resolve(presetId);
      const resolvedId = resolved.id;
      return {
        agentPreset: resolvedId,
        setup: async (agentCtx: Context) => {
          await presets.mount(agentCtx, resolvedId);
          if (channelSetup) await channelSetup(agentCtx);
        },
      };
    } catch (err) {
      this.logger.warn(
        `im-qqbot: preset ${presetId ?? '(default)'} unavailable: ${err instanceof Error ? err.message : String(err)} — using host composition`,
      );
      return channelSetup ? { setup: channelSetup } : {};
    }
  }

  /** 该聊天是否已有在册或已持久化映射过的会话（用于判定话题是否为首次建档，以及话题根引用去重） */
  hasKnownSession(scope: ChatScope, peerId: string): boolean {
    const key = this.sessionKey(scope, peerId);
    if (this.sessions.has(key)) return true;
    return Boolean(this.modelResolver.getSessionId(key));
  }

  /** 查找新话题对应的父聊天会话（严格只读，绝不跨账号、不打断/不归档父会话） */
  private resolveThreadForkParent(
    scope: ChatScope,
    peerId: string,
    replyTarget?: ReplyTarget,
  ): { parentKey: string; parentSessionId: string; parentAgent?: DshAgent } | undefined {
    const pref = replyTarget?.platformRef && typeof replyTarget.platformRef === 'object'
      ? (replyTarget.platformRef as Record<string, unknown>)
      : undefined;
    const prefIsThread = Boolean(pref && (pref.isThread === true || pref.chatType === 'thread'));
    let parentPeerId = pref && typeof pref.parentPeerId === 'string' && pref.parentPeerId.trim()
      ? pref.parentPeerId.trim()
      : undefined;
    if (!parentPeerId) {
      const persisted = this.lookupKnownThreadParent(scope, peerId);
      if (persisted.isThread && persisted.parentPeerId) {
        parentPeerId = persisted.parentPeerId;
      }
    }
    if (!prefIsThread && !parentPeerId) return undefined;
    if (!parentPeerId || parentPeerId === peerId) return undefined;

    const explicitParentScope = pref?.parentScope === 'c2c' || pref?.parentScope === 'group'
      ? (pref.parentScope as ChatScope)
      : undefined;
    const candidateScopes: ChatScope[] = explicitParentScope
      ? [explicitParentScope]
      : ['group', 'c2c'];

    for (const candScope of candidateScopes) {
      const candKey = this.sessionKey(candScope, parentPeerId);
      const liveRec = this.sessions.get(candKey);
      if (liveRec?.sessionId) {
        return {
          parentKey: candKey,
          parentSessionId: String(liveRec.sessionId),
          parentAgent: liveRec.agent,
        };
      }
      const persistedSid = this.modelResolver.getSessionId(candKey);
      if (persistedSid) {
        return {
          parentKey: candKey,
          parentSessionId: persistedSid,
          parentAgent: this.agents.get(persistedSid),
        };
      }
      const detSid = this.currentSessionId(candKey);
      const liveHostAgent = detSid ? this.agents.get(detSid) : undefined;
      if (liveHostAgent) {
        return {
          parentKey: candKey,
          parentSessionId: detSid,
          parentAgent: liveHostAgent,
        };
      }
    }
    return undefined;
  }

  /**
   * 首次为话题创建独立会话时，尝试从父聊天会话 fork 历史上下文（参考 `forkCurrentSession` 安全边界）：
   * - 仅在父会话存在至少 1 个已落盘完成回合时分叉（`latestCompletedPrefixBoundary`）；
   * - 省略 `parentSession`（避免被 `deep-ptc` 等插件误判成子 Agent）；
   * - 全程严格只读父会话（绝不取消、释放或归档父会话）；
   * - 任何异常、无历史或并发换代均平滑返回 `undefined` 交由上层回退普通新建。
   */
  private async tryForkThreadFromParent(params: {
    targetKey: string;
    childId: SessionId;
    parent: { parentKey: string; parentSessionId: string; parentAgent?: DshAgent };
    baseComposed: { agentPreset?: string; setup?: (agentCtx: Context) => void | Promise<void> };
    route: ModelRoute | undefined;
    slimPlan: Parameters<SessionManager['gateSetup']>[1];
    captureSetup: (
      baseSetup: ((agentCtx: Context) => void | Promise<void>) | undefined,
      slim: Parameters<SessionManager['gateSetup']>[1],
    ) => ((agentCtx: Context) => void | Promise<void>) | undefined;
    resetLocalSetupCtx: () => void;
    wantCwd: string;
    entryEpoch: number;
  }): Promise<{
    handle: DshAgentHandle;
    agentPreset?: string;
    inheritedParentPreset?: string;
  } | undefined> {
    const {
      targetKey,
      childId,
      parent,
      baseComposed,
      route,
      slimPlan,
      captureSetup,
      resetLocalSetupCtx,
      wantCwd,
      entryEpoch,
    } = params;
    const isStale = () => this.disposed || (this.sessionEpoch.get(targetKey) ?? 0) !== entryEpoch;

    const sessionQuery = (() => {
      try {
        return this.ctx.get('sessionQuery') as {
          observeSession?: (
            id: string,
            options?: { projectionMode?: 'all' | 'none' },
          ) => Promise<{
            events?: readonly { seq?: number; type?: string; surfaceOp?: string }[];
            persistedEventCount?: number;
            data?: {
              persistedEventCount?: number;
              fork?: (cid: string, opts: { at: number; meta?: Record<string, unknown> }) => Promise<unknown>;
            };
            [Symbol.dispose]?: () => void;
          }>;
        } | undefined;
      } catch {
        return undefined;
      }
    })();
    if (typeof sessionQuery?.observeSession !== 'function' || typeof this.agents.createFromData !== 'function') {
      return undefined;
    }

    try {
      // 若父会话在线且宿主支持 flush，先尽力刷盘确保刚回复完的最新一轮也被纳入分叉前缀
      const flushable = this.getSessionsService() as unknown as { flush?: (s: unknown) => Promise<void> } | undefined;
      if (parent.parentAgent && typeof flushable?.flush === 'function') {
        await flushable.flush(parent.parentAgent.session).catch((err: unknown) => {
          this.logger.debug?.(`thread-fork: flush(parent) 失败（继续 observe）: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      if (isStale()) return undefined;

      // 若父会话配置过独立 /preset 覆盖而本话题尚未配置覆盖（或预约），继承父会话人格；
      // 本话题已有显式预约预设时优先使用本话题预约，不被父会话覆盖
      let forkComposed = baseComposed;
      let inheritedParentPreset: string | undefined;
      const ownPresetOverride = this.modelResolver.getPendingPreset(targetKey) || this.modelResolver.getSessionPreset(targetKey);
      const parentPresetOverride = !ownPresetOverride ? this.modelResolver.getSessionPreset(parent.parentKey) : undefined;
      if (parentPresetOverride && parentPresetOverride !== baseComposed.agentPreset) {
        forkComposed = await this.composePreset(parentPresetOverride);
        inheritedParentPreset = parentPresetOverride;
        if (isStale()) return undefined;
      }

      const observed = await sessionQuery.observeSession(parent.parentSessionId, { projectionMode: 'none' });
      try {
        if (isStale()) return undefined;
        const rawPersisted = Number.isFinite(observed.persistedEventCount)
          ? observed.persistedEventCount
          : (Number.isFinite(observed.data?.persistedEventCount) ? observed.data?.persistedEventCount : undefined);
        const persistedCount = rawPersisted !== undefined ? Math.max(0, Math.floor(rawPersisted)) : undefined;
        const persistedEvents = persistedCount !== undefined
          ? observed.events?.slice(0, persistedCount)
          : observed.events;
        const boundary = latestCompletedPrefixBoundary(persistedEvents);
        if (boundary === undefined || typeof observed.data?.fork !== 'function') {
          this.logger.debug?.(
            `thread-fork: 父会话尚无已完成回合或不支持 data.fork，回退空白新建: key=${targetKey} parent=${parent.parentSessionId}`,
          );
          return undefined;
        }

        const childData = await observed.data.fork(childId, {
          at: boundary,
          meta: {
            cwd: wantCwd,
            ...(forkComposed.agentPreset ? { agentPreset: forkComposed.agentPreset } : {}),
          },
        });
        const disposeChildData = () => {
          try {
            const disposable = childData as { [Symbol.dispose]?: () => void; dispose?: () => void } | undefined;
            if (typeof disposable?.[Symbol.dispose] === 'function') disposable[Symbol.dispose]!();
            else disposable?.dispose?.();
          } catch { /* ignore */ }
        };
        if (isStale()) {
          disposeChildData();
          return undefined;
        }

        let created: DshAgentHandle;
        try {
          resetLocalSetupCtx();
          created = await this.agents.createFromData(childData, {
            ...(route ? { agentOptions: this.toAgentOptions(route) } : {}),
            ...(forkComposed.setup ? { setup: captureSetup(forkComposed.setup, slimPlan) } : {}),
          });
        } catch (createErr) {
          disposeChildData();
          throw createErr;
        }

        if (isStale()) {
          try { created.agent.cancel({ kind: 'user' }); } catch { /* ignore */ }
          try { await created.dispose(); } catch { /* ignore */ }
          return undefined;
        }

        this.applyModelRoute(created.agent, route, 'fork-thread');
        if (slimPlan && forkComposed.setup && !this.lockSlimSession(childId, slimPlan, forkComposed.agentPreset ?? '')) {
          this.rollbackSlim(created.agent);
        }
        this.logger.info(
          `created new thread session (forked from parent=${parent.parentSessionId} @ ${boundary}): key=${targetKey} sessionId=${childId} preset=${forkComposed.agentPreset ?? 'none'}`,
        );
        return {
          handle: created,
          agentPreset: forkComposed.agentPreset,
          inheritedParentPreset,
        };
      } finally {
        try { observed[Symbol.dispose]?.(); } catch { /* ignore */ }
      }
    } catch (err) {
      this.logger.warn(
        `thread-fork 失败（回退空白新建）: key=${targetKey} parent=${parent.parentSessionId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /** 获取或恢复或创建会话（get → resume → create） */
  async getOrCreate(
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
    opts?: { forceNew?: boolean; presetOverride?: string },
  ): Promise<SessionRecord> {
    const key = this.sessionKey(scope, peerId);
    /**
     * ★★ 4.2：进入本次创建时的"代次"。
     *
     * 这个函数里有多个 `await`（forkCurrentSession / resume / create），期间**别的调用**
     * 可能已经把同一个 key 换掉了（最典型：`forceNew` 轮换新档、或并发的普通调用先建完）。
     * 原来最后是无条件 `bumpEpoch + sessions.set` —— 晚到的旧调用会**覆盖掉新档**，
     * 表现为"刚 /new 出来的新会话立刻变回旧档"（历史串台、模型/preset 被回滚）。
     * 所以这里记下入口代次，写回前比对；不一致就丢弃自己建的那份。
     */
    let entryEpoch = this.sessionEpoch.get(key) ?? 0;
    const wantCwd = absCwdOf(this.config.cwd) || process.cwd();
    const prevCfg = this.modelResolver.getSessionCfg(key);

    // ── cwd 指纹校验(2026-09-08, 响应上游 issue #43: cwd 改了要能换会话) ──
    // 背景: sessionId 由 sessionKey 确定性派生, 与 cwd 无关 → 改 cwd 后 resume 仍命中旧 cwd 会话。
    // ⚠️ 只比 cwd 不比 preset: preset 有热更新通道(dock 人格编辑器保存即热更), 改 preset 不应扔会话历史。
    // 变更处理:
    //   ① 活跃会话在内存 → fork 继承历史 + 新 cwd 建新档(对话无缝迁移, 旧档存档可回看)= 热迁移
    //   ② 无活跃会话(重启后首条消息)→ 无法 fork 旧会话(不在内存), 清记录走 create 用新 cwd(旧文件保留可回看)
    if (prevCfg && (prevCfg.cwd ?? '') !== wantCwd) {
      const active = this.sessions.get(key);
      if (active) {
        this.logger.info(`getOrCreate: cwd 已变更, fork 热迁移(继承历史): key=${key} old=${prevCfg.cwd ?? '(未记录)'} new=${wantCwd}`);
        // forkCurrentSession 内部用 this.config.cwd(新值)建子会话并继承历史 seed;
        // ⚠️ 2026-09-14 同款修复：模型要跟"会话实际在用的"走，不能取默认链（否则热迁移也会换模型）
        const route = this.getEffectiveModel(scope, peerId)
          ?? this.modelResolver.getEffectiveRoute(key, active.sessionId);
        const migRes = await this.forkCurrentSession(key, active, route, true);
        if (migRes.status === 'committed') {
          try { this.modelResolver.setSessionCfg(key, { cwd: wantCwd }); } catch { /* ignore */ }
          active.replyTarget = replyTarget;
          active.lastActivity = Date.now();
          return active;
        }
        if (migRes.status === 'route-failed') {
          // 拒绝把未迁移成功的旧工作目录记录交给入站（避免在旧 cwd 下执行操作）
          throw new Error(`getOrCreate: cwd 热迁移子会话模型路由写入失败，已保留原状态并中止旧工作目录投递 key=${key}`);
        }
        if (migRes.status === 'superseded') {
          const latest = this.sessions.get(key);
          // 仅当已被并发迁移到 wantCwd 才放行；若只是被同会话原地模型切换顶掉（仍在旧 cwd），拒绝投递到旧目录
          if (latest && this.modelResolver.getSessionCfg(key)?.cwd === wantCwd) {
            latest.replyTarget = replyTarget;
            latest.lastActivity = Date.now();
            return latest;
          }
          if (latest) {
            throw new Error(`getOrCreate: cwd 热迁移被同会话操作取代，当前会话仍在旧工作目录，中止投递 key=${key}`);
          }
        }
        // degraded（旧句柄已释放且 sessions 已删）或 superseded 后无活动记录：
        // 轮换新 sessionId 并清除旧 cwd 指纹，确保下方按 wantCwd 新建会话（绝不 resume 旧目录会话）
        try {
          this.modelResolver.setSessionId(key, SessionId(randomUUID()));
          this.modelResolver.clearSessionCfg(key);
        } catch { /* ignore */ }
        entryEpoch = this.bumpEpoch(key);
      } else {
        this.logger.info(`getOrCreate: cwd 已变更且无活跃会话, 弃旧开新: key=${key} old=${prevCfg.cwd ?? '(未记录)'} new=${wantCwd}(旧会话文件保留)`);
        this.modelResolver.clearSessionId(key);
        this.modelResolver.clearSessionCfg(key);
      }
    }

    let existing = this.sessions.get(key);
    if (existing?.adopted && this.agents.get(existing.sessionId) !== existing.agent) {
      // 被借用的外部/Web Agent 已被外部关闭或替换：丢弃僵尸记录，走下方干净恢复/重建
      this.logger.info(`getOrCreate: adopted external agent no longer live, detaching stale record key=${key} sessionId=${existing.sessionId}`);
      this.sessions.delete(key);
      existing = undefined;
    }
    const applyThreadMeta = (rec: SessionRecord, rt: ReplyTarget | undefined): void => {
      const pref = rt?.platformRef && typeof rt.platformRef === 'object'
        ? (rt.platformRef as Record<string, unknown>)
        : undefined;
      if (pref && (pref.isThread === true || pref.chatType === 'thread')) {
        rec.isThread = true;
        if (typeof pref.parentPeerId === 'string' && pref.parentPeerId.trim()) {
          rec.parentPeerId = pref.parentPeerId.trim();
        }
        if (typeof pref.parentChatKey === 'string' && pref.parentChatKey.trim()) {
          rec.parentChatKey = pref.parentChatKey.trim();
        }
        if (typeof pref.rootMessageKey === 'string' && pref.rootMessageKey.trim()) {
          rec.rootMessageKey = pref.rootMessageKey.trim();
        }
      }
      // Web 恢复或预热等缺少 platformRef 的路径：回退持久化台账补齐话题父群坐标（loadKnownThreadParents 已按 mtime:size 缓存）
      if (!rec.isThread || !rec.parentPeerId) {
        const persisted = this.lookupKnownThreadParent(rec.scope, rec.peerId);
        if (persisted.isThread) {
          rec.isThread = true;
          if (!rec.parentPeerId && persisted.parentPeerId) {
            rec.parentPeerId = persisted.parentPeerId;
          }
        }
      }
    };

    if (existing) {
      existing.replyTarget = replyTarget;
      applyThreadMeta(existing, replyTarget);
      existing.lastActivity = Date.now();
      // 会话已存在且配置一致 → 指纹刷新为当前值(防止误判)
      try { this.modelResolver.setSessionCfg(key, { cwd: wantCwd }); } catch { /* ignore */ }
      // 2026-09-11 主人定「触发会话时反归档」: 这条消息把该会话激活了 → 顺带把它从归档里拉回可见。
      // (主人主动归档的会话保持归档, 只有真的被消息用到才回来; 幂等 + fail-soft, 不阻塞主链)
      void unarchiveSession(this.ctx, existing.sessionId, this.logger);
      // ★★ 2026-11-06（主人实测：重启后**第一个 step** 里 vote 仍 unknown）：
      //   这里的 `return existing` 是**早返回** —— 上一版只在新会话创建路径（末尾）await 了
      //   `mountChannelTools`，而重启后会话是从磁盘恢复的（走这条复用路径），
      //   于是彻底跳过了注册 ⇒ 第一个 step 又是空的。
      //   两条路径都要 await 加载完，才能保证"会话一存在，扩展就已注册"。
      try {
        if (existing.agentCtx) {
          await mountChannelTools(existing.agentCtx as never, {
            dataRoot: this.resolveDataRootSmart(),
            config: this.config,
            cwd: String(this.config.cwd ?? ''),
            agent: existing.agent,
          });
        }
      } catch { /* 加载失败不影响复用会话 */ }
      return existing;
    }

    // 2026-09-11 主人反馈「炸了的会话在 QQ 上没法弃号重开」: 磁盘会话损坏(历史加载失败)时
    // resume 必失败, 且 sessionId 是 sessionKey 确定性派生的(重试还是同一个坏档)。
    // forceNew → 先把本 peer 的 sessionId 轮换成全新随机 id(断开坏档, 旧档文件原样保留),
    // 后面走标准创建链: resume 命中不到 → 落到 create, 得到干净新档; 下次入站也 resume 新档。
    // ★ 2026-11-15：轮换前先把**旧 sessionId**记下来 —— 新档**建成功后**才归档它
    //   （CodeRabbit：原来在这里就归档，若后面 resume/create 全失败、startNewSession 返回 failed，
    //     旧档已经被藏起来了，而实际上没有任何新档取代它 ⇒ 得等创建成功再归档）
    const hadPersistedMapping = Boolean(this.modelResolver.getSessionId(key));
    const preRotate = String(this.currentSessionId(key) ?? '');
    if (opts?.forceNew) {
      const rotated = SessionId(randomUUID());
      try { this.modelResolver.setSessionId(key, rotated); } catch { /* ignore */ }
      try { this.modelResolver.setSessionCfg(key, { cwd: wantCwd }); } catch { /* ignore */ }
      // ★★ 4.2（第二版修正）：**轮换时立刻推进代次，并把它当作自己的 entryEpoch**。
      //   不推进的话：无活跃会话时，普通入站 M1 和 /new 同时进来，两者 entryEpoch 都是 0；
      //   只要 M1 先完成并 bump 到 1，后完成的 /new 反而会被判"过期"、丢弃自己建的新档、退回旧档
      //   （而 modelResolver 已经被 /new 改成废弃新 id，旧档还被归档了）。
      entryEpoch = this.bumpEpoch(key);
      this.logger.info(`getOrCreate(forceNew): 弃档重开 key=${key} new=${rotated} epoch=${entryEpoch}`);
    }

    // 2026-09-11: 先定 sessionId, 再按「会话级」查模型路由 —— 新会话(sessionId 无 override)回落全局默认
    // ⚠️ 2026-12-06（审计 1.2）：这里必须是 `let` —— 下面 "create 撞已存在" 时会把 id 轮换成新的，
    //   轮换后的 id 要回写，否则 record.sessionId 记的还是旧档，后续按它查 agent / 出站全部错位。
    let sessionId = SessionId(this.currentSessionId(key));
    const route = this.modelResolver.getEffectiveRoute(key, sessionId);
    this.logger.info(`getOrCreate: key=${key} route=${route ? `${route.provider}/${route.model}` : 'host-default'} sessionId=${sessionId}`);

    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;
    let agentPreset: string | undefined;
    let inheritedParentPreset: string | undefined;
    let createdInWantCwd = false;
    let consumedNewSessionPreset: string | undefined;
    let consumedPendingOrigin: string | undefined;
    let clearPendingExplicit = false;
    // 每次 getOrCreate 调用私有的 setup ctx 捕获，避免并发建会话交错写坏实例级共享字段（CWE-362）
    let localSetupCtx: Context | undefined;
    const captureSetup = (
      baseSetup: ((agentCtx: Context) => void | Promise<void>) | undefined,
      slim: Parameters<SessionManager['gateSetup']>[1],
    ): ((agentCtx: Context) => void | Promise<void>) | undefined => {
      if (!baseSetup) return undefined;
      const gated = this.gateSetup(baseSetup, slim);
      return async (agentCtx: Context): Promise<void> => {
        localSetupCtx = agentCtx;
        if (gated) await gated(agentCtx);
      };
    };

    const live = this.agents.get(sessionId);
    const isAdopted = Boolean(live);
    if (live) {
      agent = live;
      this.logger.info(`reusing live agent: key=${key}`);
      // 2026-09-11 主人反馈修正: 「web 上改了模型, 重启后不应回退」。
      // live agent 通常带宿主/ web 设置的模型(会话持久化恢复) → **无 QQ override 时尊重它**,
      // 避免 QQ 默认路由(官方)把 web 设置覆盖回退。
      // 仅当 QQ 侧 /bot-model 明确设过 override 时, 才用 QQ 设置覆盖(QQ 优先, 双向持久)。
      if (this.modelResolver.hasOverride(key, sessionId)) {
        this.applyModelRoute(agent, route, 'live-override');
      }
    } else {
      const trackedInflightSids = new Set<string>([String(sessionId)]);
      this.trackInflightCreate(String(sessionId), key);
      try {
      // resume 严格沿用该会话自身预设（slim 建档快照 > sessionPresets > config.preset），绝不提前挂载 pendingPresets
      const resumePresetArg = this.slimBindingOf(sessionId)?.presetId || this.effectivePreset(key);
      const composed = await this.composePreset(resumePresetArg);
      const slimPlan = this.resolveSlimPlan(key);
      agentPreset = composed.agentPreset;
      try {
        if (opts?.forceNew) {
          throw new Error('forceNew: skip resume and create fresh session');
        }
        const hasExplicitOverride = this.modelResolver.hasOverride(key, sessionId);
        const resumeRoute = this.modelResolver.getResumeRoute(key, sessionId);
        const resumed = await this.agents.resume({
          resumeSessionId: sessionId,
          ...(resumeRoute ? { agentOptions: this.toAgentOptions(resumeRoute) } : {}),
          ...(composed.setup ? { setup: captureSetup(composed.setup, this.slimBindingOf(sessionId)) } : {}),
        });
        agent = resumed.agent;
        handle = resumed;
        // ★ 2026-12-29 修：与 live 分支保持一致——仅当 QQ 侧显式写过会话级 override，
        //   或宿主恢复后拿不到任何有效模型（空/旧档案兜底）时才调用 applyModelRoute。
        //   禁止在无 override 时用全局默认模型（agentDefaultModel，会随其他 Web 会话切模型变动）
        //   覆盖已有会话档案中持久化保存的原模型！
        const restoredModel = this.readAgentModelRoute(agent);
        if (hasExplicitOverride) {
          this.applyModelRoute(agent, resumeRoute ?? route, 'resume-override');
        } else if (!restoredModel) {
          this.applyModelRoute(agent, resumeRoute ?? route, 'resume-fallback');
        }
        const effectiveResumed = this.readAgentModelRoute(agent) ?? resumeRoute;
        this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${effectiveResumed ? `${effectiveResumed.provider}/${effectiveResumed.model}` : 'session-own'}`);
        // 更新配置指纹(会话已存在且配置一致 → 指纹刷新为当前值)
        try { this.modelResolver.setSessionCfg(key, { cwd: wantCwd }); } catch { /* ignore */ }
      } catch (resumeErr) {
        // ★ 2026-10-26 修（外部作者 wuwo1979 用真机日志定位）：
        //   原来这里是**裸 catch** —— resume 的真实失败原因被吞掉，一行日志都不留，
        //   然后用**同一个 sessionId** 去 create。若该 id 在宿主 store 里已存在，
        //   create 抛 `session "xxx" already exists` → 冒到 inbound 的 catch → **整条消息消失**
        //   （他的 harness.log 里一天出现约 50 次）。
        //   改为：① 先把 resume 错误 warn 出来；② create 撞 already exists 时轮换 sessionId 再试一次。
        const resumeMsg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
        this.logger.warn(`resume 失败(改走 create): key=${key} sessionId=${sessionId} err=${resumeMsg}`);

        // 确认需要新建会话后（无论话题分叉还是普通创建），统一选择本会话显式 presetOverride 或待生效 pendingPreset
        const pendingAtCreate = !opts?.presetOverride ? this.modelResolver.getPendingPreset(key) : undefined;
        const newSessionPresetArg = opts?.presetOverride ?? pendingAtCreate;
        const createComposed = newSessionPresetArg && newSessionPresetArg !== composed.agentPreset
          ? await this.composePreset(newSessionPresetArg)
          : composed;
        // 仅当目标预设真实解析成功（createComposed.agentPreset 非空）才视作已应用，解析失败回退时保留预约不误清
        const targetPresetResolved = Boolean(newSessionPresetArg && createComposed.agentPreset);

        // 新话题首次建档（非 /new forceNew 且此前从未落盘过本话题映射）优先从父聊天会话 fork 历史上下文
        const threadForkParent = (!opts?.forceNew && !hadPersistedMapping)
          ? this.resolveThreadForkParent(scope, peerId, replyTarget)
          : undefined;
        const forkedThread = threadForkParent
          ? await this.tryForkThreadFromParent({
              targetKey: key,
              childId: sessionId,
              parent: threadForkParent,
              baseComposed: createComposed,
              route,
              slimPlan,
              captureSetup,
              resetLocalSetupCtx: () => { localSetupCtx = undefined; },
              wantCwd,
              entryEpoch,
            })
          : undefined;

        if (forkedThread) {
          agent = forkedThread.handle.agent;
          handle = forkedThread.handle;
          agentPreset = forkedThread.agentPreset;
          inheritedParentPreset = forkedThread.inheritedParentPreset;
          createdInWantCwd = true;
          if (targetPresetResolved && forkedThread.agentPreset) {
            consumedNewSessionPreset = forkedThread.agentPreset;
            consumedPendingOrigin = pendingAtCreate;
            clearPendingExplicit = Boolean(opts?.presetOverride);
          }
        } else {
          if (this.disposed) {
            throw new Error(`getOrCreate: SessionManager 已卸载，拒绝创建会话 key=${key}`);
          }
          if ((this.sessionEpoch.get(key) ?? 0) !== entryEpoch) {
            const latestRec = this.sessions.get(key);
            if (latestRec && opts?.forceNew !== true) {
              latestRec.replyTarget = replyTarget;
              latestRec.lastActivity = Date.now();
              return latestRec;
            }
          }
          try {
            agentPreset = createComposed.agentPreset;
            if (targetPresetResolved && createComposed.agentPreset) {
              consumedNewSessionPreset = createComposed.agentPreset;
              consumedPendingOrigin = pendingAtCreate;
              clearPendingExplicit = Boolean(opts?.presetOverride);
            }
            localSetupCtx = undefined;
            const created = await this.agents.create({
              sessionId,
              meta: {
                cwd: absCwdOf(this.config.cwd) || process.cwd(),
                ...(agentPreset ? { agentPreset } : {}),
              },
              ...(route ? { agentOptions: this.toAgentOptions(route) } : {}),
              ...(createComposed.setup ? { setup: captureSetup(createComposed.setup, slimPlan) } : {}),
            });
            agent = created.agent;
            // ★ 2026-11-27：agentOptions 之外再显式写一次强度（新宿主按 agent.model.select 走每轮下发）
            this.applyModelRoute(agent, route, 'create-effort');
            handle = created;
            createdInWantCwd = true;
            this.logger.info(`created new session: key=${key} preset=${agentPreset ?? 'none'}`);
            // 需求 A · POC：新建会话建档（开关开着才有意义）
            if (slimPlan && createComposed.setup && !this.lockSlimSession(sessionId, slimPlan, createComposed.agentPreset ?? '')) this.rollbackSlim(created.agent);
            // 记录配置指纹(create 用当前 cwd/preset; 下次配置变更据此弃旧开新)
            try { this.modelResolver.setSessionCfg(key, { cwd: wantCwd }); } catch { /* ignore */ }
          } catch (createErr) {
            const createMsg = createErr instanceof Error ? createErr.message : String(createErr);
            // create 撞上"该 id 已存在" → 轮换一个新 id 重试一次（旧档文件原样保留，消息不再丢）
            if (!/already exists/i.test(createMsg)) throw createErr;
            const rotated = SessionId(randomUUID());
            this.logger.warn(`create 撞已存在 → 轮换 sessionId 重试: ${sessionId} → ${rotated}`);
            // ★ 2026-12-17（CodeRabbit Major）：冲突轮换出的 ID 暂存在本次调用的局部变量 sessionId 中，
            //   **禁止**在代次检查前写入 modelResolver.setSessionId —— 否则并发的延迟 fresh 切模型
            //   已确认的新会话 ID F 会被过期恢复覆写丢失！代次检查通过后会在提交处统一发布。
            sessionId = rotated;
            trackedInflightSids.add(String(rotated));
            this.trackInflightCreate(String(rotated), key);
            const retryPending = !opts?.presetOverride ? this.modelResolver.getPendingPreset(key) : undefined;
            const retryPresetArg = opts?.presetOverride ?? retryPending;
            const retryComposed = retryPresetArg && retryPresetArg !== composed.agentPreset
              ? await this.composePreset(retryPresetArg)
              : composed;
            agentPreset = retryComposed.agentPreset;
            if (retryPresetArg && retryComposed.agentPreset) {
              consumedNewSessionPreset = retryComposed.agentPreset;
              consumedPendingOrigin = retryPending;
              clearPendingExplicit = Boolean(opts?.presetOverride);
            } else {
              consumedNewSessionPreset = undefined;
              consumedPendingOrigin = undefined;
              clearPendingExplicit = false;
            }
            localSetupCtx = undefined;
            const created2 = await this.agents.create({
              sessionId: rotated,
              meta: {
                cwd: absCwdOf(this.config.cwd) || process.cwd(),
                ...(agentPreset ? { agentPreset } : {}),
              },
              ...(route ? { agentOptions: this.toAgentOptions(route) } : {}),
              ...(retryComposed.setup ? { setup: captureSetup(retryComposed.setup, slimPlan) } : {}),
            });
            agent = created2.agent;
            this.applyModelRoute(agent, route, 'create-effort');
            handle = created2;
            createdInWantCwd = true;
            this.logger.info(`created new session(轮换后): key=${key} sessionId=${rotated} preset=${agentPreset ?? 'none'}`);
            // 需求 A · POC：新建会话建档（轮换后的 id）
            if (slimPlan && retryComposed.setup && !this.lockSlimSession(rotated, slimPlan, retryComposed.agentPreset ?? '')) this.rollbackSlim(created2.agent);
          }
        }
      }
      } finally {
        for (const trackedSid of trackedInflightSids) {
          this.untrackInflightCreate(trackedSid, key);
        }
      }
    }

    // ★ 2026-11-15（CodeRabbit）：**新档确实建成功了，这时才归档旧档**。
    // ★★ 4.2（第二版修正）：归档挪到**代次校验通过之后**（见下）——
    //   否则一个被判过期的 forceNew 仍会把正在用的旧档归档。

    const ownAgentCtx = localSetupCtx ?? ((agent as { ctx?: Context } | undefined)?.ctx);
    const record: SessionRecord = {
      sessionKey: key,
      sessionId,
      agent,
      handle: handle ?? { agent, dispose: async () => {} },
      adopted: isAdopted,
      replyTarget,
      scope,
      peerId,
      senderId,
      lastActivity: Date.now(),
      agentPreset,
      // 自愈用：使用本次创建私有的 localSetupCtx（不再读跨 await 共享的 lastSetupCtx）
      agentCtx: ownAgentCtx,
      channelToolsReady: (ownAgentCtx as unknown as { [k: symbol]: unknown } | undefined)?.[CTX_TOOLS_READY] === true,
    };
    applyThreadMeta(record, replyTarget);

    // ★★ 4.2：**写回前先核对代次**（详见 entryEpoch 注释）。
    //   不一致 ⇒ 本次创建已过期：拆掉自己建的句柄，返回当前在册的那份（绝不覆盖）。
    const curEpoch = this.sessionEpoch.get(key) ?? 0;
    if (curEpoch !== entryEpoch) {
      this.logger.warn?.(
        `getOrCreate: 晚到创建已过期（epoch ${entryEpoch} → ${curEpoch}），丢弃本次会话 key=${key} sessionId=${sessionId}`,
      );
      // ★★ 4.2（第二版修正）：**只在安全时才 cancel** ——
      //   若走的是 `agents.get(sessionId)` 复用分支（handle === undefined），
      //   这个 agent 可能正是胜出方在用的同一个，cancel 它会打断正在跑的回合。
      const curRec = this.sessions.get(key);
      const safeToKill = handle !== undefined && agent !== curRec?.agent;
      if (safeToKill) {
        try { agent.cancel({ kind: 'user' }); } catch { /* 已结束 */ }
        try {
          await (record.handle?.dispose?.() ?? Promise.resolve());
        } catch (err) {
          if (handle) this.enqueuePendingDispose(String(sessionId), agent, handle);
          this.logger.warn(`getOrCreate stale dispose failed (queued for retry): key=${key} sid=${sessionId} err=${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // ★★ 4.2（第五版修正）：**映射修复必须在 forceNew 抛错之前** ——
      //   反例：普通调用 B 在 forceNew 调用 A 轮换出 ID 之后、A 创建之前读到该 ID；
      //   B 先创建成功并提交记录；A 的 create 报 already exists 并把映射改成新 ID U；
      //   A 因 B 已提交而被判过期 —— 如果此时先抛 SESSION_SUPERSEDED，**映射就停在 U**，
      //   而 B 的记录用的正是 A 轮换出的 ID；B 的记录被回收后，后续消息会恢复 U（空会话）。
      const latestRec = this.sessions.get(key);
      // ★★ 4.2（第四版修正）：**恢复持久映射** ——
      //   普通恢复在 create 返回 already exists 时会把映射改成轮换后的 sessionId（并写盘）。
      //   若这期间 /new 完成了换代，本次会话被丢弃、但**映射还指着被丢弃的 id**：
      //   内存记录被回收后 `currentSessionId()` 会读到这个死 id，后续消息会恢复一个
      //   **新建的空会话**而不是 /new 创建的那个（且该映射已写盘，重启后仍然有效）。
      //   只在本映射确实指向"我们被丢弃的那个 id"时才恢复，避免误伤无关的 clearModelOverride。
      if (this.modelResolver.getSessionId(key) === sessionId) {
        try {
          if (latestRec) this.modelResolver.setSessionId(key, latestRec.sessionId);
          else if (opts?.forceNew === true) this.modelResolver.clearSessionId(key);
        } catch { /* ignore */ }
      }
      // forceNew 被取代：**不能**返回旧档（用户会收到"开新成功"的回执，实际还在旧档）
      if (opts?.forceNew === true) {
        const err = new Error(`getOrCreate: forceNew 被并发请求取代（epoch ${entryEpoch} → ${curEpoch}）key=${key}`);
        (err as Error & { code?: string }).code = 'SESSION_SUPERSEDED';
        throw err;
      }
      if (latestRec) {
        // 普通调用：后来者的 replyTarget 更新（新 msgId）→ 刷新被动回复锚点，别丢
        latestRec.replyTarget = replyTarget;
        latestRec.lastActivity = Date.now();
        return latestRec;
      }
      // ★ 2026-12-17（CodeRabbit）：延迟空档切换（fresh）在无活跃会话时推进了代次并轮换了新 sessionId；
      //   若入站恢复恰好被其作废，直接按新 sessionId 重试一次（限 1 次，防无限递归），不落入错误分支。
      const nextSid = this.currentSessionId(key);
      if (!(opts as { _epochRetry?: boolean } | undefined)?._epochRetry && nextSid && nextSid !== sessionId) {
        this.logger.info(`getOrCreate: 并发轮换到新 sessionId=${nextSid}，按新 ID 重试恢复 key=${key}`);
        return this.getOrCreate(scope, peerId, senderId, replyTarget, { ...opts, _epochRetry: true } as typeof opts);
      }
      throw new Error(`getOrCreate: 并发换代后当前会话已不存在（${entryEpoch} → ${curEpoch}）key=${key}`);
    }

    // ★ 2026-12-18（PR #155 复审 Major）：若管理器在 getOrCreate 等待期间已卸载，
    //   拒绝发布新会话记录；释放句柄前必须确认没有其他活跃管理器已通过宿主注册表复用同一个 agent，
    //   避免热重建重叠窗口误杀继任者的活跃会话。
    if (this.disposed) {
      let adoptedByLiveMgr = false;
      try {
        const reg = await import('../features/session-registry.js');
        const all = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
        adoptedByLiveMgr = all.some((m) => {
          if (!m || m === this) return false;
          const byPeer = typeof m.findByPeer === 'function' ? m.findByPeer(scope, peerId) : undefined;
          if (byPeer?.agent === agent) return true;
          const bySid = typeof m.findBySessionId === 'function' ? m.findBySessionId(sessionId) : undefined;
          return bySid?.agent === agent;
        });
      } catch { /* ignore */ }
      if (handle !== undefined && !adoptedByLiveMgr) {
        try { agent.cancel({ kind: 'user' }); } catch { /* ignore */ }
        try {
          await (record.handle?.dispose?.() ?? Promise.resolve());
        } catch (err) {
          this.logger.warn(`getOrCreate disposed-manager cleanup failed (manager already disposed): key=${key} sid=${sessionId} err=${err instanceof Error ? err.message : String(err)}`);
        }
      }
      throw new Error(`getOrCreate: SessionManager 已卸载，拒绝发布会话 key=${key}`);
    }

    // ★ 4.2：**代次校验通过后**才归档旧档（被判过期的 forceNew 不该动旧档）
    if (opts?.forceNew && preRotate && this.config.archiveOnNewSession !== false) {
      void archiveSessionDurably(this.ctx, preRotate, this.logger);
    }

    this.bumpEpoch(key);
    this.sessions.set(key, record);
    // ★★ 4.2（第五版修正）：**胜出操作提交时确认并持久化自己的 sessionId** ——
    //   反例：群申请恢复 A 与 /new B 并发；A 因 already exists 把映射改成 U 后先到这里，
    //   此时 B 尚未提交 ⇒ `latestRec` 为空 ⇒ A 把映射**清掉**。
    //   B 随后仍能通过代次校验并提交 T，但如果提交时不回写映射，
    //   会话被空闲回收后 `currentSessionId()` 会回退到派生 ID，而不是用户刚开启的 T。
    //   所以提交后无条件对齐一次（幂等、代价极小）。
    try {
      if (this.modelResolver.getSessionId(key) !== sessionId) {
        this.modelResolver.setSessionId(key, sessionId);
      }
      if (consumedNewSessionPreset && createdInWantCwd) {
        this.modelResolver.setSessionPreset(key, consumedNewSessionPreset);
        // 仅当预约值未被创建期间并发的 /preset 改成其他预设时才清除，防丢新预约
        if (clearPendingExplicit || (consumedPendingOrigin && this.modelResolver.getPendingPreset(key) === consumedPendingOrigin)) {
          this.modelResolver.clearPendingPreset(key);
        }
      } else if (inheritedParentPreset && !this.modelResolver.getSessionPreset(key)) {
        this.modelResolver.setSessionPreset(key, inheritedParentPreset);
      }
      // 仅在本次确按 wantCwd 新建了会话、或此前从未记录过 cwd 指纹时写入 wantCwd，
      // 避免给 resume 出来的旧目录会话错误盖上新 cwd 指纹。
      if (createdInWantCwd || !this.modelResolver.getSessionCfg(key)?.cwd) {
        this.modelResolver.setSessionCfg(key, { cwd: wantCwd });
      }
    } catch { /* ignore */ }

    // 修复侧边栏归属(上游 PR #21 移植): 创建/恢复会话后挂到 cwd 对应工作区分组,
    // 防刷新后落 Ungrouped。幂等 + fail-soft(内部全吞), fire-and-forget 不阻塞主链。
    void attachSessionToWorkspaceWithRetry(this.ctx, this.config.cwd, sessionId, this.logger, {
      // 同上：以活动记录为准，不看 resolver 映射（会被 clearModelOverride 清掉）
      isStale: () => {
        const rec = this.sessions.get(key);
        if (!rec) return true;
        return String(rec.sessionId ?? '') !== sessionId;
      },
    });

    // ★★ 2026-11-05（issue #39 问题 1 的**真正根治点**，主人追问"为什么非得在 QQ 里说话才注册"）：
    //   扩展工具的注册原来只挂在 `agent/inbox/claimed` 与 `agent/pre-step` 两个钩子上 ——
    //   它们都是**回合事件**。于是会话说"创建了、但没跑过回合"时（冷启动后的空闲会话），
    //   工具清单里空空如也；必须等一条入站消息跑完一个回合才恢复。
    //
    //   但注册所需的 `agentCtx` 在**会话创建完成时就已经有了**（`this.lastSetupCtx`），
    //   跟回合没有任何关系 ⇒ 这里就地注册一次，让"会话存在"就等于"工具就绪"。
    //   幂等：`applyExtToolVisibility` 内部有签名比对，重复调用是零动作。
    try {
      const selfTag0 = instanceTagOfManager(this);
      if (selfTag0) applyExtToolVisibility(record.agentCtx, selfTag0);
      // ★★ 2026-11-06（主人实测：第一个 step 里 vote 仍 unknown，第二个 step 才有）：
      //   `mountChannelTools` 是 **async**（要 await loadExtensionTools 动态 import 每个 .mjs），
      //   而宿主时序是 claim → **assemble（拍工具表快照）** → pre-step。
      //   之前各处都是 `void mountChannelTools(...)`（不等待）⇒ 扩展还没加载完，
      //   快照已经拍好了 ⇒ **本回合第一个 step 看不到**，要等下一个 step 重新组包才出现。
      //   这里在会话创建（async 上下文）里**真的 await**，让"会话建好"就等于"扩展已注册完"。
      if (record.agentCtx) {
        await mountChannelTools(record.agentCtx as never, {
          dataRoot: this.resolveDataRootSmart(),
          cwd: String(this.config.cwd ?? ''),
          agent: record.agent,
          // ★ 审核 P0-3：漏了这个 ⇒ 新建会话时 opts.config 是 undefined
          //   ⇒ toolVisible 三个分支全 miss ⇒ 32 个工具（含 10 个群治理）全部重新注册。
          //   这条路径是「每个新会话」的必经之路，不是边角。
          config: this.config,
        });
      }
      // ★★ 2026-11-25（/bot-new 之后 context_* 三件套消失、重启才好）：mountChannelTools 只挂内置工具，
      //   不碰 context_compact/drop/memo —— 那三个原先只在 agent/inbox/claimed 注册，
      //   而"建会话"不是消息 claim ⇒ 事件不触发 ⇒ 工具永远不挂到重启。这里同点位补一次。
      try { this.syncScopedToolsOnClaim(record.agent); } catch { /* 失败不影响建会话 */ }
      try { this.attachPanelToolIfEnabled(record); } catch { /* 失败不影响建会话 */ }
    } catch { /* 注册失败不影响建会话 */ }



    return record;
  }

  /** `qq_panel_manage` 滑动空闲过期时间：5 分钟无调用即永久失效，需主人再次通过 Dock 或 /panel 触发注册 */
  static readonly PANEL_TOOL_IDLE_TTL_MS = 5 * 60_000;
  /** 按会话记录的面板工具滑动租约（带单调代次 gen 与在途计数 inFlight，防并发回滚误删与跨代误续期） */
  private readonly panelToolLeases = new Map<string, { gen: number; expiresAt: number; inFlight: number }>();
  private panelLeaseSeq = 0;
  /**
   * 本回合由主人在 DSH 宿主 WebUI 直接打字触发的会话（source.kind==='user' && typeof source.rpcId==='string'）。
   * 值：`at` = 最近一次确认（标记 / 同回合后续 step）的时间戳；`turn` = 标记时的宿主回合号（拿不到为 undefined）。
   *
   * ★ 2026-12-18（PR #154 复审 Major）撤销路径（任一命中即清）：
   *   ① 宿主 `session/event`（`(session, event)` 双参数）的 `turn/end`；
   *   ② outbound 的 `turn/end` 复位、QQ 空闲入站派发、`injectToPeer` / 出站 appendWake / 违规重试等后台唤醒；
   *   ③ `agent/pre-step` 发现**已进入新回合且本批没有新的界面直发消息**（兜住其它所有 followup 路径）；
   *   ④ 超过 `TURN_STALE_MS`（与 healStuckTurn 同口径）未再确认 → 惰性过期；
   *   ⑤ `disposeAll()`。
   */
  private readonly webDirectTurnSessions = new Map<string, { at: number; turn?: number }>();

  /** 标记某会话当前回合为主人在 DSH 宿主界面直接发送（由 pre-step 调用；不要求配置主人白名单） */
  markWebDirectTurn(sessionId: string, turn?: number): void {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return;
    this.webDirectTurnSessions.set(sid, { at: Date.now(), turn: Number.isFinite(turn) ? turn : undefined });
  }

  /** 清除 DSH 宿主界面直发回合标记 */
  clearWebDirectTurn(sessionId: string | undefined): void {
    const sid = String(sessionId ?? '').trim();
    if (sid) this.webDirectTurnSessions.delete(sid);
  }

  /** 查询某会话当前回合是否为主人在 DSH 宿主界面直接发送（过期惰性清理，fail-closed） */
  isWebDirectTurn(sessionId: string | undefined): boolean {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return false;
    const ent = this.webDirectTurnSessions.get(sid);
    if (!ent) return false;
    if (Date.now() - ent.at > TURN_STALE_MS) {
      this.webDirectTurnSessions.delete(sid);
      return false;
    }
    // 身份同源不变量：内存里有该会话记录时，本回合归属必须仍是白名单主人。
    //   任何后台唤醒 / 普通入站 / turn/end 复位都会把 turnSenderId 清空或改成别人 ⇒ 标记随之失效，
    //   不必在每条 followup 路径上逐一补清理（漏一条就是一次越权）。
    try {
      const rec = this.findBySessionId(sid) as { turnSenderId?: string } | undefined;
      if (rec) {
        const owners = normalizeOwners(this.config.groupAdmin?.owners);
        const actor = String(rec.turnSenderId ?? '').trim();
        if (!actor || (actor !== WEB_DIRECT_ACTOR && !owners.includes(actor))) {
          this.webDirectTurnSessions.delete(sid);
          return false;
        }
      }
    } catch { /* 反查失败按原标记判定 */ }
    return true;
  }

  /**
   * 已见过的界面直发消息键（消息 id 或 rpcId），用于区分「新消息」与「重放消息」。
   * ★ 2026-12-18（CodeRabbit）：不能用正文是否带 DIRECT_MARK 前缀判断授权 —— 主人粘贴以该前缀开头的新消息会被误判为重放；
   *   前缀只用于避免重复显示标记。容量有上限，超出按插入顺序淘汰最旧的。
   */
  private readonly seenWebDirectMsgKeys = new Set<string>();
  private static readonly SEEN_WEB_DIRECT_CAP = 512;

  /** 记一条界面直发消息键；返回 true = 第一次见（新消息） */
  private noteWebDirectMsgKey(key: string): boolean {
    if (!key) return true;
    if (this.seenWebDirectMsgKeys.has(key)) return false;
    this.seenWebDirectMsgKeys.add(key);
    while (this.seenWebDirectMsgKeys.size > SessionManager.SEEN_WEB_DIRECT_CAP) {
      const oldest = this.seenWebDirectMsgKeys.values().next().value;
      if (oldest === undefined) break;
      this.seenWebDirectMsgKeys.delete(oldest);
    }
    return true;
  }

  // ── 扩展可控的「插话 / 排队」单会话覆盖（2026-12-18 主人定） ─────────────────────
  //   设置页 `behavior.debounce.busySendMode` 是全局默认；扩展可以按会话临时覆盖，
  //   让 AI 在不同任务里自己决定「专注（queue）」还是「边聊边干（interject）」。
  //   只存内存：重启 / 热重建后自动回到设置页配置，不会把临时决定写死。
  private readonly busySendModeOverrides = new Map<string, BusySendModeOverride>();

  private busyKey(scope: string, peerId: string): string {
    const sc = scope === 'c2c' ? 'c2c' : scope === 'group' ? 'group' : '';
    const pid = String(peerId ?? '').trim();
    return sc && pid ? `${sc}:${pid}` : '';
  }

  /**
   * 设置 / 清除单会话的繁忙消息策略覆盖。
   * @param mode `'queue'` 专注（新消息等本回合结束再处理）/ `'interject'` 边聊边干（插进当前回合下一步）/ `null` 清除覆盖
   * @param opts.ttlMs 多少毫秒后自动失效（≥ 1 秒）
   * @param opts.untilTurnEnd 本回合 turn/end 时自动失效
   * @returns 参数合法并已生效时返回 true
   */
  setBusySendModeOverride(
    scope: string,
    peerId: string,
    mode: BusySendMode | null,
    opts?: { ttlMs?: number; untilTurnEnd?: boolean; by?: string },
  ): boolean {
    const k = this.busyKey(scope, peerId);
    if (!k) return false;
    if (mode === null) {
      this.busySendModeOverrides.delete(k);
      return true;
    }
    if (mode !== 'queue' && mode !== 'interject') return false;
    // 显式传了 ttlMs 就必须是有限正数；传错（0 / 负数 / NaN / Infinity）直接拒绝，绝不静默变成「永久覆盖」
    let expiresAt: number | undefined;
    if (opts?.ttlMs !== undefined) {
      const ttl = Number(opts.ttlMs);
      if (!Number.isFinite(ttl) || ttl <= 0) return false;
      expiresAt = Date.now() + Math.max(1_000, ttl);
    } else if (opts?.untilTurnEnd === true) {
      // 只设 untilTurnEnd 时加一道与卡死自愈同口径的兜底过期：turn/end 漏达 / 旧会话被替换时不至于永久残留
      expiresAt = Date.now() + TURN_STALE_MS;
    }
    this.busySendModeOverrides.set(k, {
      mode,
      expiresAt,
      untilTurnEnd: opts?.untilTurnEnd === true,
      by: opts?.by ? String(opts.by).slice(0, 80) : undefined,
      setAt: Date.now(),
    });
    return true;
  }

  /** 读取单会话覆盖（过期惰性清理）；没有覆盖返回 undefined */
  getBusySendModeOverride(scope: string, peerId: string): BusySendModeOverride | undefined {
    const k = this.busyKey(scope, peerId);
    if (!k) return undefined;
    const ov = this.busySendModeOverrides.get(k);
    if (!ov) return undefined;
    if (ov.expiresAt !== undefined && Date.now() >= ov.expiresAt) {
      this.busySendModeOverrides.delete(k);
      return undefined;
    }
    return { ...ov };
  }

  /** 生效中的繁忙消息策略：单会话覆盖 > 设置页 `behavior.debounce.busySendMode` > 默认 queue */
  effectiveBusySendMode(scope: string, peerId: string): { mode: BusySendMode; source: 'override' | 'config'; override?: BusySendModeOverride } {
    const ov = this.getBusySendModeOverride(scope, peerId);
    if (ov) return { mode: ov.mode, source: 'override', override: ov };
    const raw = (this.config.behavior as { debounce?: { busySendMode?: unknown } } | undefined)?.debounce?.busySendMode;
    return { mode: raw === 'interject' ? 'interject' : 'queue', source: 'config' };
  }

  /** turn/end：撤销该会话上 `untilTurnEnd` 的覆盖（内存无记录时按本实例持久映射反查 peer，并校验仍为当前绑定会话） */
  private clearTurnScopedBusyOverride(sessionId: string): void {
    if (this.busySendModeOverrides.size === 0) return;
    let scope = '';
    let peerId = '';
    const rec = this.findBySessionId(sessionId) as { scope?: string; peerId?: string } | undefined;
    if (rec?.scope && rec.peerId) {
      scope = String(rec.scope);
      peerId = String(rec.peerId);
    } else {
      // 空闲回收 / 重启后由宿主恢复、不在 this.sessions 里的会话：用本实例 sessionKey 反解
      try {
        const sk = this.sessionKeyOfSession(sessionId);
        const parsed = SessionManager.parseAnySessionKey(sk);
        if (parsed) {
          // 代次守卫：确认结束的仍是该 peer 当前绑定的会话，避免 /new 换档后旧会话晚到的 turn/end 误清掉新会话的覆盖
          const activeRec = this.sessions?.get(sk) as { sessionId?: string } | undefined;
          if (activeRec && String(activeRec.sessionId ?? '') !== sessionId) return;
          if (this.modelResolver) {
            const curSid = String(this.currentSessionId(sk) ?? '');
            if (curSid && curSid !== sessionId) return;
          }
          scope = parsed.scope;
          peerId = parsed.peerId;
        }
      } catch { /* ignore */ }
    }
    if (!scope || !peerId) return;
    const k = this.busyKey(scope, peerId);
    const ov = k ? this.busySendModeOverrides.get(k) : undefined;
    if (ov?.untilTurnEnd) this.busySendModeOverrides.delete(k);
  }

  /** 获取当前有效租约代次（>0 表示未过期；过期且无在途调用时自动清理并返回 0） */
  getPanelToolLeaseGen(scope: 'group' | 'c2c', peerId: string): number {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return 0;
    const pk = `${sc}:${pid}`;
    const lease = this.panelToolLeases.get(pk);
    if (!lease) return 0;
    if (lease.expiresAt <= Date.now()) {
      if (lease.inFlight <= 0) this.panelToolLeases.delete(pk);
      return 0;
    }
    return lease.gen;
  }

  /** 查询该会话是否仍处于有效的 5 分钟面板工具租约内（过期自动清理并返回 false；用于拒绝新工具调用） */
  hasPanelToolForPeer(scope: 'group' | 'c2c', peerId: string): boolean {
    return this.getPanelToolLeaseGen(scope, peerId) > 0;
  }

  /** 查询该会话是否仍持有未过期或在途（inFlight > 0）的面板租约（供插话隔离与权限校验共用，跨到期点不提前解除隔离） */
  hasActiveOrInFlightPanelLease(scope: 'group' | 'c2c', peerId: string): boolean {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return false;
    const pk = `${sc}:${pid}`;
    const lease = this.panelToolLeases.get(pk);
    if (!lease) return false;
    if (lease.expiresAt <= Date.now() && lease.inFlight <= 0) {
      this.panelToolLeases.delete(pk);
      return false;
    }
    return true;
  }

  /** 进入一次 `qq_panel_manage` 调用：校验未过期后返回其租约代次并递增在途计数 */
  enterPanelToolCall(scope: 'group' | 'c2c', peerId: string): number {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return 0;
    const pk = `${sc}:${pid}`;
    const lease = this.panelToolLeases.get(pk);
    if (!lease) return 0;
    if (lease.expiresAt <= Date.now()) {
      if (lease.inFlight <= 0) this.panelToolLeases.delete(pk);
      return 0;
    }
    lease.inFlight += 1;
    return lease.gen;
  }

  /** 离开一次 `qq_panel_manage` 调用：释放指定代次的在途计数，且仅当仍为同一代次租约时续期 5 分钟 */
  leavePanelToolCall(
    scope: 'group' | 'c2c',
    peerId: string,
    expectedGen: number,
    shouldExtend: boolean,
    ttlMs = SessionManager.PANEL_TOOL_IDLE_TTL_MS,
  ): void {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid || expectedGen <= 0) return;
    const pk = `${sc}:${pid}`;
    const lease = this.panelToolLeases.get(pk);
    if (!lease || lease.gen !== expectedGen) return;
    lease.inFlight = Math.max(0, lease.inFlight - 1);
    if (shouldExtend) {
      lease.expiresAt = Date.now() + Math.max(1_000, ttlMs);
    } else if (lease.expiresAt <= Date.now() && lease.inFlight <= 0) {
      this.panelToolLeases.delete(pk);
    }
  }

  /** 每次 `qq_panel_manage` 调用完成后重置 5 分钟滑动计时器（兼容旧调用方） */
  touchPanelToolLease(scope: 'group' | 'c2c', peerId: string, ttlMs = SessionManager.PANEL_TOOL_IDLE_TTL_MS): void {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return;
    const lease = this.panelToolLeases.get(`${sc}:${pid}`);
    if (!lease || lease.expiresAt <= Date.now()) return;
    lease.expiresAt = Date.now() + Math.max(1_000, ttlMs);
  }

  /** 回滚刚登记但唤醒失败的面板工具租约（传入 expectedGen 时仅撤回同代次租约，绝不误删并发新请求刷新的租约） */
  revokePanelToolForPeer(scope: 'group' | 'c2c', peerId: string, expectedGen?: number): void {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return;
    const pk = `${sc}:${pid}`;
    if (expectedGen !== undefined) {
      const cur = this.panelToolLeases.get(pk);
      if (!cur || cur.gen !== expectedGen) return;
    }
    this.panelToolLeases.delete(pk);
  }

  /**
   * 实时校验当前回合是否有权执行 `qq_panel_manage` 的远端读写操作（fail-closed）：
   *  0. 首先校验 5 分钟滑动租约仍在有效期内或在途（`hasActiveOrInFlightPanelLease`）；
   *  1. 若绑定了 `boundSessionId`，必须与当前活跃会话 `rec.sessionId` 一致（防止被替换的旧档重新领取后借新会话授权）；
   *  2. 仅认回合启动时绑定的 `record.panelTurnAuthorized === true`（彻底杜绝普通群友回合中途被混合批次插话升级为面板特权回合）；
   *  3. 其余（空 actor、定时任务、后台唤醒、普通群成员、回合已结束）→ 一律拒绝。
   */
  isPanelManageAuthorized(scope: 'group' | 'c2c', peerId: string, boundSessionId?: string): boolean {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return false;
    if (!this.hasActiveOrInFlightPanelLease(sc, pid)) return false;
    const rec = this.findByPeer(sc, pid) as { sessionId?: string; panelTurnAuthorized?: boolean } | undefined;
    if (rec) {
      if (boundSessionId && rec.sessionId && String(rec.sessionId) !== boundSessionId) return false;
      if (rec.panelTurnAuthorized === true) return true;
      return !!rec.sessionId && this.isWebDirectTurn(String(rec.sessionId));
    }
    // 空闲回收/重启后直接在 DSH 宿主 WebUI 恢复并打字的回合（会话不在 this.sessions 中）
    return !!boundSessionId && this.isWebDirectTurn(boundSessionId);
  }

  /** 按会话启用一次 `qq_panel_manage` 工具并开启新一轮 5 分钟滑动租约（仅当会话已在内存并挂载成功时返回 true；否则登记待建会话时挂载并返回 false） */
  enablePanelToolForPeer(scope: 'group' | 'c2c', peerId: string, ttlMs = SessionManager.PANEL_TOOL_IDLE_TTL_MS): boolean {
    const sc: 'group' | 'c2c' = scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(peerId ?? '').trim();
    if (!pid) return false;
    const pk = `${sc}:${pid}`;
    const gen = ++this.panelLeaseSeq;
    this.panelToolLeases.set(pk, { gen, expiresAt: Date.now() + Math.max(1_000, ttlMs), inFlight: 0 });
    const rec = this.findByPeer(sc, pid);
    if (!rec) return false; // 会话尚未建好，getOrCreate / claimed 时自动挂上
    return this.attachPanelToolIfEnabled(rec);
  }

  private attachPanelToolIfEnabled(
    rec: { scope?: string; peerId?: string; sessionId?: string; agent?: unknown; agentCtx?: unknown } | undefined,
    extraCtx?: unknown,
  ): boolean {
    if (!rec) return false;
    const sc: 'group' | 'c2c' = rec.scope === 'c2c' ? 'c2c' : 'group';
    const pid = String(rec.peerId ?? '').trim();
    if (!pid || !this.hasPanelToolForPeer(sc, pid)) return false;
    const boundSessionId = String(rec.sessionId ?? '').trim() || undefined;
    const ns = String(this.config.settingsNs ?? '').trim() || 'im-qqbot';
    const agCtx = (rec.agent as { ctx?: unknown } | undefined)?.ctx;
    // 严格确保只向属于本 agent 的 ctx 注册（若 agCtx 已知且与 rec.agentCtx 不同，不往可疑旧 ctx 写）
    const safeRecCtx = (!agCtx || rec.agentCtx === agCtx) ? rec.agentCtx : undefined;
    return ensurePanelToolOnAgent([extraCtx, agCtx, safeRecCtx], {
      ns,
      scope: sc,
      peerId: pid,
      getApiClient: () => this.mediaApi ?? this.groupAdmin,
      enterLeaseCall: () => this.enterPanelToolCall(sc, pid),
      leaveLeaseCall: (gen, shouldExtend) => this.leavePanelToolCall(sc, pid, gen, shouldExtend),
      isAuthorized: () => this.isPanelManageAuthorized(sc, pid, boundSessionId),
    });
  }

  /**
   * 2026-09-11: 把 QQ 侧 override 路由应用到 agent.options。
   * 仅当 QQ 侧 /bot-model 明确设过 override 时调用(QQ 设置优先, 持久生效);
   * 无 override 时**不覆盖** —— 尊重宿主/ web 设置的模型(重启后不回退)。
   */
  /**
   * 给一个活的 agent 应用模型路由。
   *
   * ★★ 2026-10-31（对照 DSH v0.2.1-alpha.4 起的官方升级指南 `session-model-selection`）：
   *   新宿主把"选模型"做成了 agent 上**受控的引用** `agent.model`（`ModelSelectionRef`）：
   *     · `current`   —— 下一步进 prompt 组装时用的选择
   *     · `assembled` —— 本步已快照的选择
   *   宿主通过 `installModelSelection()` 挂 `system-prompt/assemble` / `agent/request` /
   *   `agent/pre-step` 三个监听器，用这两个字段决定真正的 provider/model。
   *   而 `agent/request` **不再允许插件改路由** —— 也就是说直接改 `agent.options` 在
   *   新宿主上会**静默失效**（用户以为切了模型，其实还是旧的）。
   *
   * 所以这里按能力分三级降级，新旧宿主都能跑：
   *   ① 有 `agent.model.current`（新宿主）→ 写它（走宿主受控通道）
   *   ② 否则有 `agent.options`（旧宿主）→ 维持原行为，直接改 options
   *   ③ 都没有 → 记一条 warn，别静默
   */
  /**
   * **反向同步**：宿主界面（输入框右下角）切了模型后，把 QQ 侧偏好也改成那个。
   *
   * 2026-11-08 主人要求：「一旦发生当前会话切换模型的事件，model-prefs.json 也跟着变」。
   * 宿主**没有**现成的"模型已切换"事件可订阅（只有每轮的 `request/header` 事件），
   * 所以这里在每轮第一步做一次**极轻的比较**：读 `agent.model.current()`，
   * 与偏好里存的（或当前路由）不一致 ⇒ 说明是用户刚在界面上切的，采纳它。
   *
   * @returns 是否发生了采纳（用于日志）
   */
  /**
   * 「上一次看到的宿主模型选择」——用来判断**宿主是否真的变了**。
   *
   * 2026-11-08 主人点破的关键：QQ 侧写偏好 + 宿主侧 pre-step 采纳，这两条路会**互相覆盖**。
   * 单靠"和偏好比"不够：我们刚把偏好写成 high、宿主还没生效（或反过来），就会来回打。
   * 加这个哨兵后规则变成：**只有宿主的当前选择与上次看到的不同，才采纳** ——
   * 宿主没动过就绝不回写偏好评，天然打断拉锯。
   */
  private readonly lastHostModel = new Map<string, string>();

  adoptHostModel(scope: ChatScope, peerId: string, agent: unknown): boolean {
    try {
      const a = agent as { model?: { current?: () => unknown } } | undefined;
      const cur = a?.model && typeof a.model.current === 'function'
        ? (a.model.current() as { provider?: string; model?: string; reasoningEffort?: string } | undefined)
        : undefined;
      if (!cur?.provider || !cur?.model) return false;

      // ⚠️ 必须和**偏好文件里存的**比，不能和 getEffectiveModel() 比 ——
      //   后者自己就会读 model.current()，两边永远相等 ⇒ 永远不采纳（第一版就这么写错的）。
      const key = this.sessionKey(scope, peerId);
      const rec = this.sessions.get(key);
      const sid = rec?.sessionId ?? this.currentSessionId(key);
      const stored = this.modelResolver.getEffectiveRoute(key, sid);
      const hostEffort = typeof cur.reasoningEffort === 'string' ? cur.reasoningEffort : undefined;

      // ★ 只认"宿主变了"：与上次看到的一致 → 说明不是用户在界面上切的，直接不动（防拉锯）
      const hostKey = `${cur.provider}/${cur.model}/${hostEffort ?? ''}`;
      const lastSeen = this.lastHostModel.get(key);
      if (lastSeen === hostKey) return false;
      this.lastHostModel.set(key, hostKey);

      const sameRoute = !!stored && stored.provider === cur.provider && stored.model === cur.model;
      // ★ 2026-11-28（紧急修）：**不再硬补默认档**。宿主的模型未必支持某个固定档
      //   （实测 `provider "opencode" model "deepseek-v4.1-flash" does not support reasoning effort "medium"`
      //    会让整个回合"本轮运行失败"）。宿主没带、存里也没有 ⇒ 就不写 effort 字段，让宿主自己决定。
      const effectiveEffort = hostEffort ?? stored?.effort;
      const sameEffort = (stored?.effort ?? '') === (effectiveEffort ?? '');
      if (sameRoute && sameEffort) return false;

      const route: ModelRoute = {
        provider: cur.provider,
        model: cur.model,
        // ★ 2026-11-27 修：宿主**没带**思考强度时，不能把已存的强度抹掉 ——
        //   原来这里写成 ...(hostEffort ? { effort: hostEffort } : {})，于是 model-prefs.json 里
        //   手工写好的 effort 会被宿主的一次无档位选择清空。这里用 effectiveEffort 保住已存值。
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      };
      // 直接写偏好：**不能走 setModelOverride** —— 它现在"同模型同强度就 return"（防白 fork），
      //   而这里正是要把宿主的新值落盘（含 effort 变化），所以绕过去，只写存储。
      this.modelResolver.setOverride(key, sid, route);
      this.logger.info(
        `[model-sync] 采纳宿主界面选择: ${cur.provider}/${cur.model}${hostEffort ? ` effort=${hostEffort}` : ''}`
        + `（原: ${stored ? `${stored.provider}/${stored.model}${stored.effort ? ` effort=${stored.effort}` : ''}` : '无'}）`,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 把内部模型路由转成宿主认识的 agentOptions。
   *
   * 宿主的 agentOptions 只有 provider/model/reasoningEffort 三个字段（见 dsh-api-session-controller 的
   * agentOptions()）。原来这里把内部路由 `{ provider, model, effort }` 直接当 agentOptions 传，
   * effort 被宿主丢掉 ⇒ 宿主按"没开思考"建会话，第一轮 body 就是 thinking:{type:'disabled'}。
   * 本地 27B 在无思考档位时会把 reply_gate 当成"开口开关"连传 reply:false，整轮被 hook 取消，
   * 用户看到的是满屏 tool call aborted 且一个字不回（2026-11-27 实测）。缺档时补默认档。
   */
  private toAgentOptions(route: ModelRoute): { provider: string; model: string; reasoningEffort?: string } {
    return {
      provider: route.provider,
      model: route.model,
      // ★ 2026-11-28：只在**确实设了**档位时才带上。硬补一个固定值会让不支持的模型整轮报错。
      ...(route.effort ? { reasoningEffort: route.effort } : {}),
    };
  }

  private applyModelRoute(agent: DshAgent, route: ModelRoute | undefined, label: string): boolean {
    if (!route) return false;
    const a = agent as unknown as {
      /** 新宿主：AgentModel 实例（current()/select() 都是**方法**） */
      model?: { current?: () => unknown; select?: (sel: unknown) => void };
      options?: { provider?: string; model?: string };
    };

    // ① 新宿主：AgentModel 实例（**方法**，不是属性！）
    //    宿主提供受控选型接口时，select() 失败必须直接返回 false，禁止回落 options（options 不会改变 current()）。
    const m = a.model as unknown as {
      current?: () => { provider?: string; model?: string; reasoningEffort?: string } | undefined;
      select?: (sel: unknown) => void;
    } | undefined;
    if (m && typeof m.current === 'function' && typeof m.select === 'function') {
      try {
        const cur = m.current();
        const sameModel = Boolean(cur && cur.provider === route.provider && cur.model === route.model);
        const next: { provider: string; model: string; reasoningEffort?: string } = {
          provider: route.provider,
          model: route.model,
        };
        if (route.effort) {
          next.reasoningEffort = route.effort;
        } else if (!route.effortCleared && sameModel && cur?.reasoningEffort) {
          // 同模型且未显式清档时保留原思考强度；跨服务商/跨模型或显式清档时不带旧 reasoningEffort
          next.reasoningEffort = cur.reasoningEffort;
        }

        const sameEffort = (cur?.reasoningEffort ?? '') === (next.reasoningEffort ?? '');
        if (sameModel && sameEffort) return true;
        m.select(next);
        this.logger.info(
          `getOrCreate: ${label} 模型覆盖(agent.model.select) ${cur?.provider ?? '?'}/${cur?.model ?? '?'} -> ${route.provider}/${route.model}`,
        );
        return true;
      } catch (err) {
        this.logger.warn(
          `getOrCreate: ${label} agent.model.select 失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    }

    // ② 旧宿主（缺少 agent.model.select 受控接口）：直接改 options
    //    旧版 options 无法写入/清除 reasoningEffort：
    //    - 显式请求设定档位（route.effort）→ 返回 false；
    //    - 仅由清洗器标记 effortCleared 时，区分「当前 options 确实有档位需清除（返回 false）」与
    //      「当前本来就没有档位（放行更新 provider/model，不阻塞 live-override 与无档位模型切换）」。
    const liveOpts = a.options as { provider?: string; model?: string; reasoningEffort?: string } | undefined;
    if (!liveOpts) {
      this.logger.warn(`getOrCreate: ${label} 无法应用模型路由（agent 既无 model.select 也无 options）: ${route.provider}/${route.model}`);
      return false;
    }
    const curLegacyEffort = typeof liveOpts.reasoningEffort === 'string' ? liveOpts.reasoningEffort : '';
    if (route.effort || (route.effortCleared && curLegacyEffort)) {
      this.logger.warn(`getOrCreate: ${label} 旧版 options 路径无法写入/清除思考强度变更: ${route.provider}/${route.model}`);
      return false;
    }
    if (liveOpts.provider !== route.provider || liveOpts.model !== route.model) {
      (agent as unknown as { options: { provider: string; model: string } }).options = {
        ...liveOpts,
        provider: route.provider,
        model: route.model,
      };
      this.logger.info(
        `getOrCreate: ${label} 模型覆盖(options) ${liveOpts.provider}/${liveOpts.model} -> ${route.provider}/${route.model}`,
      );
    }
    return true;
  }

  /**
   * 通道工具自愈 + 固化(2026-09-05 升级): 每次消息都全量幂等注册 channel-tools(静态 import,
   * 进程加载的就是最新 dist) → 重启后"恢复"会话的第一条消息也会自动把 reply_gate 等正式工具
   * 全部注册上,**工具永久固化, 重启不再需要 /tools-reload**(热刷只留给进程内"新增"工具的即时生效)。
   * 已注册工具重复注册会被 channel-tools 内部静默跳过(already registered), 无副作用无噪音。
   */
  async ensureChannelTools(record: SessionRecord): Promise<void> {
    if (!this.channelSender) return;
    const agentCtx = (((record.agent as { ctx?: Context } | undefined)?.ctx ?? record.agentCtx) as Context | undefined);
    if (!agentCtx) {
      diagSm('ensureChannelTools: 跳过(无 agentCtx, setup 未执行到)');
      return;
    }
    try {
      await mountChannelTools(agentCtx, { dataRoot: this.resolveDataRootSmart(), cwd: String(this.config.cwd ?? ''), config: this.config });
      (agentCtx as unknown as { [k: symbol]: unknown })[CTX_TOOLS_READY] = true;
      record.channelToolsReady = true;
      diagSm('ensureChannelTools: 全量幂等注册完成');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn?.(`im-qqbot: 工具自愈注册失败: ${msg}`);
      diagSm(`ensureChannelTools: 失败 ${msg}`);
    }
  }

  /**
   * 工具热刷新(2026-09-05, 主人定 A 方案): cache-bust 动态重载最新 dist 的 channel-tools
   * 并注册到给定 agentCtx。DSH 工具表每步现收集 → 新工具**下一轮立即对 LLM 可见**, 无需重启宿主。
   * 说明: 新增工具即时生效; 与已有工具同名的注册会被 channel-tools 内部 try/catch 跳过(保留旧实现),
   *       想更新已有工具逻辑仍需正式重启(或临时换新工具名)。
   */
  /**
   * qqChannel 上下文自愈(2026-09-05): 重启后"恢复"的会话不跑 setup → agent.ctx 上没有
   * qqChannel → 通道工具路由不到本实例(channelOf 失败 → 图库/定时落到别的实例或 C 盘幽灵库)。
   * 每次消息补一次 provide(幂等: 已是本实例就跳过)。用 record.agent.ctx(恒有)。
   */
  async ensureChannelContext(record: SessionRecord): Promise<void> {
    try {
      const agentCtx = (record.agent as { ctx?: Context } | undefined)?.ctx ?? record.agentCtx;
      if (!agentCtx || !this.channelSender) return;
      const anyCtx = agentCtx as unknown as {
        get?: (n: string) => unknown;
        provide?: (n: string, v: unknown) => unknown;
      };
      const existing = anyCtx.get?.('qqChannel') as { manager?: unknown } | undefined;
      if (existing && existing.manager === this) return; // 已是本实例
      anyCtx.provide?.('qqChannel', { manager: this, sender: this.channelSender });
      this.logger.info('im-qqbot: qqChannel 上下文自愈 provide(本实例)');
      diagSm('ensureChannelContext: provide qqChannel(本实例)');
    } catch (err) {
      diagSm(`ensureChannelContext: 失败 ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async hotReloadChannelTools(agentCtx: Context): Promise<void> {
    const url = new URL('../channel-tools.js', import.meta.url);
    // 2026-09-15 修复内存泄漏: 原用 hot=Date.now() 每次生成全新 URL,
    // channel-tools 及其整条依赖链会永久留在 ESM 模块注册表(强引用, 永不 GC)。
    // 改为按文件 mtime: dist 未更新 → URL 不变 → 复用缓存模块; 升级后 mtime 变化自动加载新代码。
    let hotVer = '';
    try {
      hotVer = String(Math.floor(statSync(fileURLToPath(url)).mtimeMs));
    } catch {
      hotVer = String(Date.now());
    }
    url.searchParams.set('hot', hotVer);
    const mod = (await import(url.href)) as { apply?: (c: Context) => unknown };
    const applyFn = (mod.apply ?? mountChannelTools) as (c: Context, o?: { dataRoot?: string; cwd?: string; agent?: unknown; config?: unknown }) => unknown;
    await applyFn(agentCtx, { dataRoot: this.resolveDataRootSmart(), cwd: String(this.config.cwd ?? ''), config: this.config });
    this.logger.info('im-qqbot: 通道工具热刷新完成(新工具已注册到 agentCtx)');
    diagSm('hotReloadChannelTools: 完成');
  }

  /** 对所有活会话的 agentCtx 执行一次工具热刷新。返回给人看的摘要文本。 */
  async reloadAllChannelTools(): Promise<string> {
    // ★ Batch 3.4：先递增挂载代次 —— 让每个 agentCtx 的内置工具签名缓存失效，
    //   否则下面 hotReload 走到 mountChannelTools 时会被「签名未变」直接跳过。
    try { bumpBuiltinMountGen(); } catch { /* 代次拿不到也不阻断热刷 */ }
    // 扩展工具的 3~5s TTL 也一起清：否则热刷后头几秒还在用旧扫描结果。
    try { clearExtensionToolsCache(); } catch { /* ignore */ }
    const seen = new Set<Context>();
    const targets: Context[] = [];
    for (const rec of this.sessions.values()) {
      const agentCtx = ((rec.agent as { ctx?: Context } | undefined)?.ctx ?? rec.agentCtx) as Context | undefined;
      if (agentCtx && !seen.has(agentCtx)) {
        seen.add(agentCtx);
        targets.push(agentCtx);
      }
    }
    // 2026-10-12 主人定：命令表也要一起热重载（此前扩展命令改了必须重启插件才生效）。
    //   放在"有没有活动会话"判断**之前** —— 没有任何会话时，命令照样能刷。
    // ★ 2026-10-27 / 2026-12-18：三套热重载都必须传本实例的 dataRoot ——
    //   此前只有 commands 传了 dataRoot，inbound / outbound 漏传，多实例并跑时 /tools-reload 会报
    //   「入站扩展表尚未注册(已注册 2 个)」或刷错出站桶。
    const dr = this.dataRoot;
    const cmdLine = describeExtCommandReload(await reloadExtCommands(dr));
    // 2026-10-12 追加：入站中间件扩展（`.qqbot-extensions/inbound/*.mjs`）同一时机一起重扫。
    //   挂载点是个"现读可变列表"的代理，重扫只是换内容 ⇒ **不重启即生效**，不用另加一条热刷入口。
    const inboundLine = describeExtInboundReload(await reloadExtInbound(dr));
    // 2026-10-16 追加：**出站**中间件扩展（`.qqbot-extensions/outbound/*.mjs`）同一时机一起重扫。
    //   链读的是模块级 `loaded` 列表 ⇒ 重扫只是换内容，**不重启即生效**，不用另加热刷入口。
    const outboundLine = describeExtOutboundReload(await reloadExtOutbound(dr));
    const extLines = `${cmdLine}\n${inboundLine}\n${outboundLine}`;
    if (targets.length === 0) {
      return `当前没有活动会话可热刷(先随便发条消息让会话跑起来, 再试 /tools-reload)\n${extLines}`;
    }
    let ok = 0; let fail = 0;
    for (const c of targets) {
      try {
        await this.hotReloadChannelTools(c);
        ok++;
      } catch (err) {
        fail++;
        this.logger.warn?.(`im-qqbot: 热刷新失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return `✅ 工具热刷新完成: ${ok} 个会话成功${fail > 0 ? `, ${fail} 个失败(见日志)` : ''}。新工具下一条消息即可用。\n${extLines}`;
  }

  /** 数据根（pre-step 与 inbox/claimed 共用一份算法 —— 差一级就会一处写、一处读）。 */
  private resolveDataRootSmart(): string {
    const direct = String(this.config.dataRoot ?? '').trim();
    if (direct) return direct;
    // ★★ 2026-12-03 修（主人实测：哈基米实例注册了鲸鱼娘的**全部**扩展工具）：
    //   原来这里读 `describeStorePath()` —— 那是 contextless-store 的**模块级单例**，
    //   同一进程里多个 qqbot 实例共用同一份模块 ⇒ `storePath` 只会是**最后一个
    //   initContextlessStore() 的实例**的根（bootstrap 各实例都会调一次）。
    //   于是「没配 dataRoot 的实例」（实测：im-qqbot-3 / 测试客户端）会拿到**别人的**
    //   数据根 → `mountChannelTools({ dataRoot })` 扫的是别人的 `.qqbot-extensions/tools`
    //   → 把别人的 30+ 个扩展工具全量注册进自己的会话（主人看到的就是这个）。
    //   ⇒ 现在改为**纯函数、只看本实例 config**：与 bootstrap / stickerDirOf / 定时器
    //   等处同一口径（`dataRootOf` = dataRoot > {cwd}/dshqqbot > 进程 cwd）。
    //   ⚠️ 绝不能再用任何"模块级单例/全局桥最后一个"当本实例的数据根。
    return dataRootOf(this.config);
  }

  /**
   * ★ 2026-10-28：把「按会话注册 4 个工具」提前到**回合开始**。
   *
   * 主人实测：关掉无上下文模式后，回合**第一个 step** 模型仍拿到旧工具表 → 调 context_memo 报
   * `unknown tool`，之后才出现「工具已更新·移除 3 个」。根因是宿主的 step 顺序（dsh-agent-loop
   * lib/index.js 的 preStep）：
   *   ① inbox.claim()             ← emit 'agent/inbox/claimed'（**同步**派发，payload 自带 agent）
   *   ② systemPrompt.assemble()   ← 工具表在这里**快照**
   *   ③ dispatch.waterfall('agent/pre-step') ← 我们原来在这里注册 ⇒ 晚了一步
   * ⇒ 在 claimed 时同步一次注册表，本 step 的请求就能用上新表；
   *   pre-step 里那次照旧保留（turn 内中途改开关 / 会话 key 反查失败时的兜底）。
   * ⚠️ 只做同步动作（emit 不 await 监听器）；任何异常静默，绝不能影响入站主链。
   */
  private syncScopedToolsOnClaim(agent: unknown): void {
    const a = agent as {
      ctx?: unknown;
      session?: { id?: string; header?: { cwd?: string } };
    } | undefined;
    if (!a) { traceContextless('[ctxtool-claim] skip: agent 为空'); return; }
    // 只碰本实例的 agent（cwd 分流：别的 bot 实例的会话工具集不归我们管）
    const cwdC0 = String(a.session?.header?.cwd ?? '');
    if (!this.nsForCwd(cwdC0)) { traceContextless('[ctxtool-claim] skip: cwd 不属本实例 cwd=' + cwdC0); return; }
    const rec = this.findByAgent(agent as never) as { agentCtx?: unknown; sessionKey?: string } | undefined;
    // ★ CodeRabbit 2026-11-25（Major）：**当前 agent 的 ctx 优先**。
    //   forkCurrentSession 换了 record.agent / record.handle，但**没换 record.agentCtx** ——
    //   原来这段优先读 rec.agentCtx ⇒ 工具全注册到**已被替换的旧上下文**上，新 agent 看不到。
    //   顺序与同文件里其它几处（a.ctx 优先）保持一致；没有 ctx 的 agent 仍回退 rec.agentCtx。
    const ctxOfTool = a.ctx ?? rec?.agentCtx;
    if (!ctxOfTool) { traceContextless('[ctxtool-claim] skip: 拿不到 agentCtx/agent.ctx rec=' + String(Boolean(rec))); return; }
    let sk = String(rec?.sessionKey ?? '').trim();
    if (!sk) {
      const sid = String(a.session?.id ?? '');
      if (sid) sk = String((this.findBySessionId(sid) as { sessionKey?: string } | undefined)?.sessionKey ?? '');
      // ★ CodeRabbit 2026-11-25（Major）：宿主**恢复**出来的 QQ 会话（resumeHostAgent 走
      //   agents.resume，不写 this.sessions）在 findByAgent / findBySessionId 眼里都不存在
      //   ⇒ 这里曾直接跳过注册。持久化的 sessionId→sessionKey 映射（model-prefs）是唯一兜底。
      if (!sk && sid) sk = this.sessionKeyOfSession(sid);
    }
    if (!sk) { traceContextless('[ctxtool-claim] skip: 拿不到 sessionKey rec=' + String(Boolean(rec)) + ' sid=' + String(a.session?.id ?? '')); return; }   // 未知 = 不动
    const smart = isContextlessActive(sk, this.config.contextlessMode)
      && contextlessSmartOf(sk, this.config.contextlessSmart);
    syncChannelScopedTools(ctxOfTool, {
      ctxTools: smart,
      groupAdmin: this.config.groupAdmin?.enabled === true,
        config: this.config,
      dataRoot: this.resolveDataRootSmart(),
      sessionKey: sk,
    });
    traceContextless('[ctxtool-claim] 回合开始同步 ctx=' + String(smart) + ' sk=' + sk);
  }

  /** cwd 分流(通用, 不写死实例名): 只对本实例配置的 cwd 匹配的 agent 注入本实例群守则。
   *  每个实例在 patch 里配自己的 cwd + settingsNs, 即自动分流;
   *  其他实例/项目(web、别的 cwd)的 agent 一律不注入, 避免群守则污染非本 bot 会话。 */
  private nsForCwd(cwd: string): string {
    // ★ CodeRabbit 2026-11-25：会话 header.cwd 是 absCwdOf() 写进去的，配置侧也必须用同一规则
    //   —— 否则配置为相对路径（如 storage/emulated/0/bot）时两侧永远不相等，本实例的会话被误判成别人的，
    //   工具静默不注册。配置为绝对路径时 absCwdOf 原样返回，行为不变。
    const selfCwd = String((absCwdOf(this.config.cwd) as string | undefined) ?? '').trim().replace(/[\/]+$/, '');
    const ns = String(this.config.settingsNs ?? '').trim() || 'im-qqbot';
    if (!selfCwd) return ns; // 未配 cwd → 对本实例所有 agent 注入(保守)
    const norm = String(cwd ?? '').replace(/[\/]+$/, '');
    if (norm === selfCwd || norm.startsWith(selfCwd + '/') || norm.startsWith(selfCwd + '\\')) return ns;
    return '';
  }

  /** 群守则热更新: 现读 settings.yaml 对应 ns 的 groupPrompt; 读失败仅回退本实例 ns 的内存 config。 */
  private readLiveGroupPromptForNs(ns: string): string {
    try {
      const reader = (this.liveSettingsReader ??= new SettingsReader());
      // ★ 评审 Minor：这里原来传 `true` 强制绕过缓存 —— 每步 pre-step 都在整文件读盘 + 解析 YAML。
      //   `loadSettings(false)` 现在自带 `mtimeMs:size` 指纹兜底（Web 改完立刻生效），
      //   传 false 就能白赚缓存收益，语义不变。
      const gp = reader.readGroupPrompt(ns, false);
      if (gp) return gp;
    } catch { /* 读失败回退内存 */ }
    const selfNs = String(this.config.settingsNs ?? '').trim() || 'im-qqbot';
    return ns === selfNs ? (this.config.groupPrompt?.trim() || '') : '';
  }

  /**
   * 群守则/固定规则 pre-step 直注(幂等): 每次消息入站调用, 全局只装一次注入器。
   *
   * 2026-09-11 考古定稿(参考 deepseek-harness/packages/context/agent-instructions):
   *  - dsh 0.1.5 的 persona 是 complete section → assemble 只保留 persona,
   *    运行时注册的 section 全被丢弃(system/message 只有人设, 实证);
   *  - context() 快照链路(assemble → RuntimeContextProjection.project)实际不记录;
   *  - 官方 agent-instructions 用 ctx.on('agent/pre-step') 把带来源 user/message
   *    折入 decision.messages(紧随 claimed batch 之后) → 直接进模型请求, 绕开 assemble。
   *
   * 本实现:
   *  - 宿主根 ctx 监听 agent/pre-step; cwd 分流(只对本实例 config.cwd 匹配的 agent 注入本实例群守则);
   *  - 每回合现读 settings.yaml(热更新); 固定通道规则 + 群守则 拼成一条 <system-reminder> user/message;
   *  - 去重靠 KV cache: 本次 messages 或会话 surface 已有同 ns+同内容 → 不重复注入;
   *    热更新内容变化 → 注入新版(历史保留旧版, 后续回合靠新版 KV cache)。
   */
  /**
   * ★★ 4.2：宿主**根作用域**监听器的 disposer（`agent/created` / `agent/inbox/claimed` / `agent/pre-step`）。
   *
   * 这三个挂在 `rootOf(this.ctx)` 上 —— 连插件作用域销毁都**不会**自动回收。
   * 不拆的话，热重建一次就永久叠一套指向**旧 SessionManager** 的僵尸监听器：
   *   · 旧实例 sessions 已 clear，却还在 `agent/created` 里跑 applyExtToolVisibility
   *   · `agent/pre-step` 每步被 N 个已死实例各处理一遍（里面还有 mountChannelTools，纯浪费）
   */
  private readonly hostListenerDisposers: Array<() => void> = [];
  /**
   * ★★ 4.2（第三版修正）：**已拆卸**。
   *
   * 为什么必须有：`disposeAll()` 之后，**在途的入站流程**可能还在 `await ensureChannelTools(...)`，
   * 恢复后会继续执行 `ensureGroupRules(record)` —— 若只靠"复位 __rulesMounted"来允许重挂，
   * 旧 manager 会**重新挂上 3 个根监听器**，而网关的幂等 dispose 不会再来清它们。
   * 热重建后旧实例因此继续参与工具注册和 pre-step 处理（僵尸）。
   * 现在改成：拆卸后**永不允许**再挂，在途流程看到 disposed 直接退出。
   */
  private disposed = false;

  async ensureGroupRules(_record: SessionRecord): Promise<void> {
    // ★ 4.2（第三版修正）：已拆卸 → 绝不再挂监听器（在途入站恢复后会走到这里）
    if (this.disposed) return;
    // issue #64: cordis ≥ 4.0.0-rc.12 移除了 ctx.root，读它直接抛错；
    // 原来这处被 `?.catch?.(()=>{})` 吞掉 ⇒ 群守则/工具表注入**静默失效**。统一走 rootOf()。
    const hostCtx = rootOf(this.ctx) as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown;
    };
    if (!hostCtx?.on || (this as unknown as Record<string, unknown>).__rulesMounted) return;
    (this as unknown as Record<string, unknown>).__rulesMounted = true;
    // ★ 2026-10-28：**回合开始前的工具表同步点**。宿主顺序是 claim → assemble（快照工具表）→ pre-step，
    //   所以只在 pre-step 里注册会晚一步（实测：开关关掉后第一个 step 仍拿到旧工具表，调用报 unknown tool）。
    //   claimed 是**同步**派发且 payload 自带 agent ⇒ 在这里同步注册表，本 step 立刻生效。
    // ★★ 2026-11-06（主人："别只在启动时判，任何开启会话的消息也该直接注册——自动化就是这样"）：
    //   `agent/created` 是**所有会话诞生的唯一收敛点** —— QQ 消息建会话、web 界面点开旧会话、
    //   宿主恢复、子代理派生…… 都会经过它。在这里注册一次，就把「会话存在 ⇒ 工具就绪」
    //   从"只覆盖插件自己建的会话"扩到"任何途径出现的会话"。
    //   注意：此时 agent 的 setup 可能还没完全跑完，`agent.ctx` 也许拿不到 tools 服务 ——
    //   `applyExtToolVisibility` 内部 fail-soft，失败不要紧：下面的 claimed / pre-step 仍会兜底重试。
    /**
     * 包一层 `hostCtx.on`：**自动收下 disposer**（见 hostListenerDisposers 注释）。
     * 用包装器而不是逐个 `track(hostCtx.on(...))`，是因为 pre-step 的回调有上百行、
     * 手工配对括号极易出错（实测扫错过一次）。
     */
    const onHost = (event: string, fn: (...args: unknown[]) => unknown): void => {
      try {
        const ret = hostCtx.on?.(event, fn);
        if (typeof ret === 'function') this.hostListenerDisposers.push(ret as () => void);
      } catch { /* 挂不上就算了（宿主版本差异），不影响主链 */ }
    };
    // ★ 2026-12-18（PR #154 复审 Major）：宿主 `session/event` 的签名是 `(session, event)` 双参数
    //   （与 transport/outbound.ts、gateway/bootstrap.ts 的注册口径一致）。原来按单对象 `{ sessionId, event }` 读，
    //   turn/end 分支永远不执行 ⇒ Web 直发标记残留到后续后台回合。兼容读旧形状仅作兜底。
    onHost('session/event', (session: unknown, event: unknown) => {
      if (this.disposed) return;
      if (this.webDirectTurnSessions.size === 0 && this.busySendModeOverrides.size === 0) return;
      try {
        const legacy = session as { sessionId?: unknown; event?: { type?: unknown } } | undefined;
        const ev = (event && typeof event === 'object' ? event : legacy?.event) as { type?: unknown } | undefined;
        if (ev?.type !== 'turn/end') return;
        const sid = sessionIdOf(session) || String(legacy?.sessionId ?? '').trim();
        if (!sid) return;
        this.webDirectTurnSessions.delete(sid);
        // 扩展设置的「本回合内专注 / 插话」覆盖随回合结束撤销
        this.clearTurnScopedBusyOverride(sid);
      } catch { /* ignore */ }
    });
    onHost('agent/created', (payload: unknown) => {
      if (this.disposed) return;   // ★ 4.2：已拆实例不再处理（防已入队的同步派发触发死实例）
      try {
        const ag = (payload as { agent?: unknown } | undefined)?.agent as
          | { ctx?: unknown; session?: { id?: string; header?: { cwd?: string } } }
          | undefined;
        if (!ag) return;
        const sidC = String(ag.session?.id ?? '').trim();
        // cwd 分流：属于本实例工作区的 agent 走完整注册；非本实例会话（如 Web / 子代理）仅当有跨重启持久化授权时恢复其显式领取的工具
        const cwdC = String(ag.session?.header?.cwd ?? '');
        if (!this.nsForCwd(cwdC)) {
          if (sidC && hasPersistedExtGrants(sidC)) {
            applyExtToolVisibility(ag.ctx, '', { sessionId: sidC });
          }
          return;
        }
        const tagC = instanceTagOfManager(this);
        if (!tagC) {
          if (sidC && hasPersistedExtGrants(sidC)) {
            applyExtToolVisibility(ag.ctx, '', { sessionId: sidC });
          }
          return;
        }
        applyExtToolVisibility(ag.ctx, this.extTagFor(ag, tagC), sidC ? { sessionId: sidC } : undefined);
        // ★★ 2026-11-25：任何途径诞生的会话都该工具就绪 —— 这里也补一次 context_* 注册（幂等）。
        try { this.syncScopedToolsOnClaim(ag); } catch { /* ignore */ }
      } catch { /* 注册失败不影响建 agent */ }
    });
    onHost('agent/inbox/claimed', (payload: unknown) => {
      if (this.disposed) return;   // ★ 4.2：同上
      const agent0 = (payload as { agent?: unknown } | undefined)?.agent;
      // ★ 2026-10-28（主人抓到）：扩展工具的注册 + 剪枝也放这里 —— 宿主是
      //   claim → assemble(工具表快照) → pre-step，放在 pre-step 会**晚一个 step**
      //   （现象：自己的工具"新增了一个 step，下个 step 又移除"）。
      // 兜底（主路径已挪到 agent/inbox/claimed；这里只防 claimed 未触发的极端情况）
      try { ensureExtToolsGlobal(this.ctx); } catch { /* ignore */ }
      try {
        // ★★ 2026-10-31（主人实测：关掉三号后，连二号自己的工具也没了）——
        //   判断"这个 agent 归不归本实例"不能只看 `findByAgent` 是否命中（对象引用/时序不同就可能失手，
        //   于是 tag 成空 ⇒ 本应注册的也被跳过 ⇒ 自己的工具消失）。
        //   统一用 `nsForCwd(session.header.cwd)` 做 cwd 分流（与 syncScopedToolsOnClaim 同一口径）：
        //     · cwd 落在本实例 cwd 下 → 本实例的 QQ 会话 ⇒ 用本实例 tag 注册自己的工具
        //     · 否则（web 普通会话等）  → tag 留空 ⇒ applyExtToolVisibility 不注册（零泄漏）
        const a0 = agent0 as { session?: { header?: { cwd?: string }; id?: string } } | undefined;
        const cwd0 = String(a0?.session?.header?.cwd ?? '');
        const sid0 = String(a0?.session?.id ?? '').trim();
        let selfTag0 = '';
        if (this.nsForCwd(cwd0)) {
          try {
            const rec0 = this.findByAgent(agent0 as never) as { ch?: { manager?: unknown } } | undefined;
            const mgr0 = rec0?.ch?.manager;
            selfTag0 = mgr0 ? instanceTagOfManager(mgr0) : String(this.config.preset ?? '').trim();
          } catch { selfTag0 = String(this.config.preset ?? '').trim(); }
        }
        // 归属判定统一收在 extTagFor 里：外实例 ⇒ 空 tag ⇒ 不注册本实例工具，但有 sessionId 持久化授权时仍恢复其显式领取的工具
        applyExtToolVisibility(
          (agent0 as { ctx?: unknown } | undefined)?.ctx,
          this.extTagFor(agent0, selfTag0),
          sid0 ? { sessionId: sid0 } : undefined,
        );
      } catch { /* ignore */ }
      try { this.syncScopedToolsOnClaim(agent0); } catch { /* ignore */ }
      // ★★ 2026-11-06（主人："web 回合拿不到 outbound_mode 等内置工具，不利于自动化"）：
      //   内置工具（toolDefs：outbound_mode / reply_gate / send_media / quote_view / group_* …）
      //   原来**只有** `inbound.ts:368` 的 `ensureChannelTools(record)` 一个注册点 ——
      //   也就是"必须有一条 QQ 消息入站"才会注册。
      //   而它们和扩展工具一样是 per-agent 的（`mountChannelTools(agentCtx)`）⇒
      //   web/桌面发起的回合、其它自动化注入的回合，全都看不到这批工具。
      //   这里在 claimed（早于 assemble 快照）补一次：mountChannelTools 内部是幂等的
      //   （重名 already registered 静默跳过），所以和 inbound 那条路不冲突。
      try {
        const agC = agent0 as { ctx?: unknown } | undefined;
        const cwdC = String((agent0 as { session?: { header?: { cwd?: string } } })?.session?.header?.cwd ?? '');
        // ★ 2026-11-06（重启后 send_media 仍报「未找到当前 QQ 会话(通道未就绪)」）：
        //   关键是**用哪个 ctx 注册**。`qqChannel` 服务是插件在 setup 阶段注入到
        //   **record.agentCtx** 上的；拿 `agent.ctx` 去 `ctx.get('qqChannel')` 很可能取不到
        //   ⇒ 工具虽在，执行时 `findSessionRec` 找不到通道 ⇒ 「通道未就绪」。
        //   所以优先用 record.agentCtx（与 inbound 老路完全一致），拿不到才回退 agent.ctx。
        const recC = this.findByAgent(agent0 as never) as
          | { agentCtx?: unknown; sessionKey?: string }
          | undefined;
        // ★★ 2026-11-06（主人实测：好几个回合了 vote 还是 unknown）：
        //   **必须注册到 `agent0.ctx`（当前回合 agent 的作用域）**，而不是 record.agentCtx。
        //   因为工具表是按**当前 agent 的 ctx** 组装的：注册到 record 那个旧对象上，
        //   本回合的 agent 根本看不到（web/桌面回合尤其如此 —— 宿主会新建 agent 对象）。
        //   之前为了"能拿到 qqChannel"改用了 record.agentCtx，结果注册成功但用不了。
        //   正解：注册到当前 ctx + **显式传 dataRoot**（qqChannel 解析有兜底，靠 dataRoot 就够了）；
        //   record.agentCtx 那份也顺手注册一遍，覆盖"同一 agent 复用"的场景。
        const ctxC = agC?.ctx;
        // ★ 2026-11-28（复审 Y32）：**"别人的会话"连内置工具都不该挂**。
        //   这里原来只按 cwd 判，而两个实例同 cwd 时一样成立 ⇒ 会给 A 的 agent 挂上
        //   **B 的** dataRoot（见下面 `setCtxEnv`）。而 `resolveCtxDataRoot()` 只认 dataRoot、
        //   不看 sessionKey（`channel-tools.ts` 里有注释说明"群管理只跟数据目录有关"）
        //   ⇒ A 的会话里调群管理/审批类工具，拿到的是 **B 的数据根与凭据**。
        //   若 B 恰好也在同一个群且是管理员，操作会"成功"，但用的是 B 的身份。
        const sidC = String((agC as { session?: { id?: string } } | undefined)?.session?.id ?? '');
        if (ctxC && this.nsForCwd(cwdC) && !this.isForeignSession(sidC)) {
          setCtxEnv(ctxC, { dataRoot: this.resolveDataRootSmart(), sessionKey: String(recC?.sessionKey ?? '') });
          // 当前回合作用域：这是本回合快照会读的那份，必须同步完成（await 不行，这里是同步派发）
          void mountChannelTools(ctxC as never, { dataRoot: this.resolveDataRootSmart(), cwd: String(this.config.cwd ?? ''), config: this.config });
          if (recC?.agentCtx && recC.agentCtx !== ctxC) {
            void mountChannelTools(recC.agentCtx as never, { dataRoot: this.resolveDataRootSmart(), cwd: String(this.config.cwd ?? ''), config: this.config });
          }
          try {
            if (recC) {
              this.attachPanelToolIfEnabled(recC as never, ctxC);
            } else if (sidC) {
              // 空闲回收后经宿主 WebUI 恢复的会话不在 this.sessions 中：按 sessionId 反查本实例 sessionKey 恢复面板工具
              if (this.platform === 'qq') {
                const skC = this.sessionKeyOfSession(sidC);
                const parsedC = SessionManager.parseAnySessionKey(skC);
                if (parsedC) {
                  const peerC = parsedC.peerId.replace(/@[0-9a-f-]{8,}$/i, '');
                  if (peerC && this.currentSessionId(skC) === sidC) {
                    this.attachPanelToolIfEnabled({ scope: parsedC.scope, peerId: peerC, sessionId: sidC, agent: agent0 }, ctxC);
                  }
                }
              }
            }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    });
    onHost('agent/pre-step', async (payload: unknown, next: unknown) => {
      // ★ 4.2：已拆实例直接放行（绝不能 return，否则会吞掉宿主的 step 链）
      if (this.disposed) return (next as () => Promise<unknown>)();
      // ★ 2026-10-10 主人要的"暴露给全部会话"：把 expose:'all' 的扩展工具挂到**插件根作用域**。
      //   ⚠️ 必须放在**最外层、无条件**执行 —— 它跟"无上下文模式"无关，任何会话的每一步都该保证注册到位。
      //   （人家最初把它塞进了下面的条件分支 ⇒ 条件不满足就永不执行 ⇒ 工具谁都看不到，连自己都看不见。）
      //   函数内部：15s 节流 + 幂等（已注册的 name@tag 直接跳过）+ fail-soft（出错静默）。
      //   2026-10-31：把当前 agent ctx 传进去 —— 扫描末尾会在**同一轮**跑 apply 剪枝，避免"先新增又移除"。
      try { ensureExtToolsGlobal(this.ctx); } catch { /* ignore */ }
      // ★ 2026-10-28：扩展工具按会话注册 —— 每个会话按「自己实例 + 已领取」注册一遍。
      //   ⚠️ 2026-10-31 修（主人实测：非 QQ 会话又能看到 expose:'all' 工具了）：
      //      `findByAgent` **没命中**（= 这个 agent 不属于本 QQ 实例，例如 web 里的普通会话）时，
      //      以前会兜底成 `this.config.preset`（本实例的 tag）⇒ 于是给**非 QQ agent**
      //      注册了 whale-girl 的工具 ⇒ 泄漏。现在：拿不到 tag 就传空，applyExtToolVisibility
      //      见到空 tag 直接不注册（非 QQ 会话零扩展工具）。
      try {
        // 与 claimed 同一口径：用 cwd 分流判断"归不归本实例"，拿不到就传空（非 QQ 会话只恢复其显式持久化授权的工具）。
        const agentP = (payload as { agent?: unknown } | undefined)?.agent;
        const aP = agentP as { session?: { id?: string; header?: { cwd?: string } } } | undefined;
        const cwdP = String(aP?.session?.header?.cwd ?? '');
        const sidP = String(aP?.session?.id ?? '').trim();
        let selfTagP = '';
        if (this.nsForCwd(cwdP)) {
          try {
            const recP = agentP ? (this.findByAgent(agentP as never) as { ch?: { manager?: unknown } } | undefined) : undefined;
            selfTagP = recP?.ch?.manager ? instanceTagOfManager(recP.ch.manager) : String(this.config.preset ?? '').trim();
          } catch { selfTagP = String(this.config.preset ?? '').trim(); }
        }
        const resolvedTagP = this.extTagFor(agentP, selfTagP);
        if (resolvedTagP || (sidP && hasPersistedExtGrants(sidP))) {
          await waitExtToolsScanIfPending(1500);
        }
        applyExtToolVisibility(
          (agentP as { ctx?: unknown } | undefined)?.ctx,
          resolvedTagP,
          sidP ? { sessionId: sidP } : undefined,
        );
      } catch { /* ignore */ }
      // ★ 2026-10-28：原来这里对**每个会话**无条件 `restrictContextTools(ctx, false)` 兜底 deny
      //   （全局注册时代的补救）。现在那四个工具改成**按 QQ 会话注册**了 ——
      //   非 QQ 会话天生看不到，也就不需要这条 deny；再调 restrain 反而会报
      //   "names unknown global tools"（全局层已经没有它们了）。整段删除。
      // ctxSmartOn 提到回调最外层（固定 trim 让位 + 后面的消费/注入都要用）
      let ctxSmartOn = false;
      // ⚠️ 2026-10-09：同一 pre-step 里有两个 try 块，后面"动态挂/卸三个上下文工具"那块
      //   需要本会话的 sessionKey 做反查兜底 —— 而 sk0 只活在前一个 try 块内，故这里提到外层存一份
      //   （反查不到就保持空串，调用方按"未知 = 不动"处理，绝不因为读不到而卸工具）。
      let skForTool = '';
      const _isCtxSmartMsg = (m: unknown): boolean => {
      try {
      const src = (m as { source?: { kind?: string } } | undefined)?.source;
      return src?.kind === 'qqbot:ctx-smart';
      } catch { return false; }
      };
      const _stripOldCtxSmart = (arr: unknown[]): unknown[] => arr.filter((m) => !_isCtxSmartMsg(m));
      const decision = await (next as () => Promise<unknown>)();
      try {
        const p = payload as {
          agent?: {
            session?: {
              header?: { cwd?: string };
              surface?: { nodes?: number[] };
              eventAt?: (seq: number) => unknown;
            };
          };
          messages?: unknown[];
        };
        const agent = p?.agent;
        // ⚠️ 当前轮次号（compaction 事件必须与它一致，见 contextless-trim 的 turn 参数注释）
        const currentTurn = Number((p as { turn?: unknown } | undefined)?.turn);
        // ⚠️ 2026-09-27：agent/pre-step 是【每个 step】都触发的！人家原来无条件压缩，
        //   结果一个回合里"思考→工具→再思考"会连压好几次（主人截图：一段里三条"上下文已压缩"）。
        //   这里只在【回合的第一个 step】做，与"回合开始前压缩一次"的预期一致。
        const currentStep = Number((p as { step?: unknown } | undefined)?.step);
        const cwd = String(agent?.session?.header?.cwd ?? '');
        const ns = this.nsForCwd(cwd);
        if (!ns) return decision; // 非本 bot agent, 不注入
        const dec = decision as { kind?: string; messages?: unknown[] };
        // ★ 2026-10-10：本步若是 aborted/interrupted（点"停止生成" / 闸门 self-cancel / 崩溃恢复），
        //   给该会话打个"刚被中止"点 ⇒ 之后插进来的消息不再被误标成 "[插话]…" 前缀（见 debounce.ts）
        if (dec?.kind === 'aborted' || dec?.kind === 'interrupted') {
          try { markTurnAborted(String((agent?.session as { id?: string } | undefined)?.id ?? '')); } catch { /* ignore */ }
        }
        if (dec?.kind !== 'enter' || !Array.isArray(dec.messages)) return decision;

        // ── 无上下文模式(2026-09-27)：登记"本回合结束后省略历史" ──
        //   ⚠️ 必须放在**群守则去重早退之前**：下面那段早退靠"surface 里已有同 ns 同内容"命中
        //      （群守则内容不变的连续回合必然命中），若登记排在它后面就**永远执行不到**，
        //      而且因为历史一直没被清、早退会一直命中 → 死锁。（2026-09-27 群聊AI排查发现）
        // ── 无上下文模式(2026-09-27 主人定)：开启后该会话每轮省略历史 ──
        //   ⚠️ 这里只做"登记"：真正清历史必须走 surface replace（shadow），而且**要等回合空闲**
        //      （插件硬约束：回合中 append 会坏记录）。所以 fire-and-forget 交给 whenIdle 后执行。
        //   ⚠️ 绝不能在 pre-step 里裁 decision.messages —— 那是"本步从收件箱取出的新消息"（见 runtime-types），
        //      裁了就等于把用户刚发的话删掉（曾实测：模型只收到 system-reminder 后空转 abort）。
        try {
          const sid0 = String((agent?.session as { id?: string } | undefined)?.id ?? '');
          let sk0 = '';
          if (sid0) {
            // ⚠️ 2026-09-27 修正：SessionRecord 的字段是 **sessionKey**（types.ts:82），
            //    之前写成 rec.key → 永远 undefined → 登记被静默跳过（表现为"开关读到了却完全没动作"）。
            const rec0 = this.findBySessionId(sid0) as { sessionKey?: string } | undefined;
            sk0 = String(rec0?.sessionKey ?? '');
            if (!sk0) for (const [k, r] of this.sessions) { if ((r as { sessionId?: string })?.sessionId === sid0) { sk0 = k; break; } }
            // ★★ 2026-11-25（CodeRabbit Major）：**宿主恢复出来的会话**（resumeHostAgent 走 agents.resume，
            //   不写 this.sessions）在前两条反查里都查不到 ⇒ sk0 为空 ⇒ 下面 ctxKey0 退化成 '__global__'
            //   ⇒ segOn0/ctxSmartOn 全 false ⇒ 1733 行的**固定窗口裁剪抢跑**（把本回合尾巴裁掉、
            //   写入 lastTrimmedTurn）⇒ 等 1819 行才通过持久映射恢复 sessionKey 时，
            //   1852 行的 trimHistoryForContextless 撞"同回合防重复"返回 false ⇒ pending 永远不执行。
            //   所以必须**在这里**（所有裁剪分派之前）就用持久映射兜底 —— 否则补消费端也改不了执行顺序。
            if (!sk0) {
              sk0 = this.sessionKeyOfSession(sid0);
              if (sk0) traceContextless('[ctxsmart] sk0 持久映射兜底: ' + sk0);
              // ★★ 2026-11-28（CodeRabbit Major）：**「别的实例的会话」和「未绑定会话」绝不能合并成同一个空串**。
              //   反查确实查到了 key、只是 appId 不属于本实例 ⇒ 那是一个**别的实例正在用的 QQ 会话**，
              //   而本实例的 pre-step 照样会收到它（两个实例同 cwd 时）。
              //   此时若按"未绑定"处理：`ctxKey0` 会退化成 `'__global__'` → 用**本实例的全局设置**
              //   走进 `trimHistoryForContextless` ⇒ 拿本实例的窗口条数去裁**别人会话**的历史（不可逆）。
              //   改之前反查能拿到对方 key、恰好被对方的智能模式挡住；本 PR 收紧判据后才暴露。
              //   正确做法：整段跳过 —— 别人的会话，一个字都不碰。
              if (this.isForeignSession(sid0)) {
                traceContextless('[ctxsmart] 外实例会话, 跳过本实例 pre-step: sid=' + sid0);
                return decision;
              }
            }
            skForTool = sk0;   // 存到外层，供"上下文工具挂/卸"那块兜底用
          }
          try {
            // ★ Batch 3.4：这两个 JSON.stringify 是**重型**的（全表 listContextless + 会话设置），
            //   而 diag 默认关闭 —— 原来每个 pre-step 都白算两遍。放到 diagEnabled() 守卫里。
            if (diagEnabled()) {
              traceContextless('pre-step 登记检查: sid=' + sid0 + ' sk=' + (sk0 || '(反查为空)')
                + ' globalMode=' + String(this.config.contextlessMode)
                // ★ 2026-12-03：这里原来是 `describeStorePath()`（模块级单例）——
                //   多实例同进程时会打印**别人**的数据根，把排查引到错方向（本次 bug 就是这么被误导的）。
                //   改成按本实例 config 推，与真正读写用的路径同一口径。
                + ' | store文件=' + join(this.resolveDataRootSmart(), '.qqbot', 'contextless.json')
                + ' | 该会话读到=' + JSON.stringify(getContextless(sk0))
                + ' | 全表=' + JSON.stringify(listContextless()));
            }
          } catch (traceErr) { traceContextless('trace 自身异常: ' + (traceErr instanceof Error ? traceErr.message : String(traceErr))); }
          // ⚠️ 2026-09-27 修：全局模式（contextlessMode: true）不能依赖 sessionKey 反查成功。
          //   实测 trace：web 会话的 sk=(反查为空)，原写法 `if (sk0 && …)` 直接跳过 →
          //   "全局开关明明开着却一条都没压"。现在 sk0 为空时用一个占位 key 走全局判定
          //   （isContextlessActive 在 globalEnabled===true 时直接返回 true）。
          // ★ 提前算：会话级「智能判断」开关（固定 N 条 trim 要用它让位）
          try {
            // ★ 2026-11-25：优先用上面算好的 sk0（已含持久映射兜底），
            //   否则恢复的会话这里又退回 findByAgent ⇒ ctxSmartOn 仍为 false，固定窗口照样抢跑。
            const sk0b = this.findByAgent(agent as never)?.sessionKey || sk0;
            if (sk0b) {
              setMemoMaxItems(contextlessMemoMaxOf(sk0b) ?? this.config.contextMemoMaxItems ?? 20);
            ctxSmartOn = isContextlessActive(sk0b, this.config.contextlessMode)
                && contextlessSmartOf(sk0b, this.config.contextlessSmart);
            }
            traceContextless('[ctxsmart] sk=' + String(sk0b) + ' enabled=' + String(sk0b ? isContextlessActive(sk0b, this.config.contextlessMode) : 'n/a') + ' smart=' + String(sk0b ? contextlessSmartOf(sk0b, this.config.contextlessSmart) : 'n/a') + ' cfgSmart=' + String(this.config.contextlessSmart) + ' => on=' + String(ctxSmartOn));
          } catch (e) { traceContextless('[ctxsmart] 异常: ' + String(e)); }
          const ctxKey0 = sk0 || '__global__';
          // ⚠️ 2026-10-01：智能判断开启时，固定 N 条**让位**（否则两条路同时压 —— 实测"界面显示已压缩 11 条"）
          // ★ 2026-11-06 分段压缩：与 window 互斥；**与 smart 可以同时开**（2026-12-05 主人纠正 ——
          //   本文件下面 1811 那段"同开时 pending 不生效"的修复，本来就是按"可以同开"设计的）
          let segOn0 = false;
          try { segOn0 = isContextlessActive(ctxKey0, this.config.contextlessMode) && contextlessSegmentOf(sk0); } catch { /* ignore */ }
          // ★★ 2026-11-25（主人实测 + 微积分指出）：**智能判断与分段压缩同开时，AI 登记的
          //   compact/drop 下一回合不生效**。原因是执行顺序：分段压缩先跑、把"上回合结束→本回合开始"
          //   那段压成占位节点；等下面消费 pending 时，那段里"消息数 <= keep+1"直接 return false，
          //   什么都删不掉 —— 但 pending 照样被 clear，工具回执还说"下一回合执行"，等于骗人。
          //   pending 是 AI 明确要求的全量操作，优先级高于"压本轮尾巴"：有 pending 就跳过本轮分段压缩。
          let pendingAhead = null;
          try {
            const skP = String(sk0 || (this.findByAgent(agent as never) as { sessionKey?: string } | undefined)?.sessionKey || "");
            const drP = this.resolveDataRootSmart();
            // ★ 2026-11-28：带上当前会话 id —— pending 按 sessionKey 存，而**历史会话**的 id
            //   仍能经派生反查映射回同一个 key ⇒ 不带 id 比对的话，打开历史会话会误消费当前会话的请求。
            if (skP && drP) pendingAhead = readContextPending(drP, skP, sid0);
            if (pendingAhead) traceContextless("[ctxorder] 本轮有 pending(" + String(pendingAhead.mode) + ") → 跳过分段压缩，交给下面消费");
          } catch { /* ignore */ }
          // ★ 2026-11-25（CodeRabbit Major）：跳过分段压缩的条件必须和"本轮**真的能消费** pending"一致。
          //   否则：上一回合登记了 compact、随后**关掉智能模式**但保留分段压缩 ⇒ pendingAhead 一直在，
          //   而下面的消费分支要求 ctxSmartOn 为真 ⇒ 既不执行也不清除 ⇒ **分段压缩被永久跳过**。
          //   正确口径：只有"有 pending **且** 智能模式开着（能消费）"才让位。
          const willConsumePending = !!pendingAhead && ctxSmartOn;
          if (pendingAhead && !ctxSmartOn) {
            traceContextless('[ctxorder] 有 pending 但智能模式已关 ⇒ 消费不了，照常跑分段压缩（pending 留着）');
          }
          // ★★ 2026-12-08：摘要结算与补注 —— 必须排在全部裁剪之前（避免正常裁剪被误判为未交付）。
          //   · 有本会话 `.summary.ready.txt` 且 surface 里能找到 `[ctxsum:<id>]` → 删盘确认交付；
          //   · 否则说明上一回合被取消 → 原地再注一次。
          try {
            if (sk0 && (!Number.isFinite(currentStep) || currentStep <= 1)) {
              const drS = this.resolveDataRootSmart();
              if (drS) {
                const sidS = String((agent?.session as { id?: string } | undefined)?.id ?? '');
                // ★★ 2026-12-08（CodeRabbit Major）：**先结算已落库的 ready，再谈补提升**。
                //   否则：恢复队首是 A、ready 里是上一轮已经落库的 B，
                //   下面"槽位被占"就一直跳过 A；而本段末尾又把 B 删掉 ⇒ 下一回合重演 ——
                //   连续成功的压缩能让 A 永远等不到交付。
                try {
                  const ready0 = readReadySummary(drS, sk0, sidS);
                  if (ready0 && summaryInSurface(agent, '[ctxsum:' + ready0.id + ']')) {
                    dropReadySummary(drS, sk0, sidS);
                    this.logger?.info?.('[contextless] 摘要已确认交付，清掉文件 session=' + sk0);
                  }
                } catch { /* 单次结算失败不阻断 */ }
                // ★★ 2026-12-08（CodeRabbit Outside diff 修）：**先补一次"压缩已完成、提升失败"的遗留**。
                //   历史已经裁过（不可逆），这里只重试提升，成功就摘掉那一项，失败留到下回合 ——
                //   全程不碰裁剪，绝不重复裁。
                // ★★ 2026-12-08（CodeRabbit 两条 Major）：三态读取 ——
                //   `error`（EACCES/EIO/JSON 坏）时**什么都不做**，绝不把恢复文件当成"空的"删掉；
                //   成功提升后只清**本次那一项**（按 id 或 'file'），不会把还在等提升的其它摘要一起清走。
                const np = readSummaryNeedPromote(drS, sk0, sidS);
                if (np.kind === 'ok') {
                  // ★ 2026-12-08：槽位用三态判断 —— `corrupt` 会被隔离挪走腾出位置，
                  //   `error`/`mismatch`/`ok` 一律 blocked（绝不覆盖读不出来的未交付摘要）。
                  if (checkReadySummarySlot(drS, sk0, sidS) === 'free') {
                    // ★ Write-Ahead：只有 `stage:'pre-trim'` 且 anchor **已不在 surface** 的项才算"裁完了"，
                    //   可以提升；anchor 还在 = 上次没裁成（会走正常裁剪流程），这里跳过。
                    // ★★ 2026-12-10（PR #130 漏网实锤）：读不到 / 不是数组时返回 **null（未知）**，
                    //   绝不能返回 `[]` —— `[].includes(x)` 恒 false ⇒ `!includes` 恒 true ⇒
                    //   把「anchor 还在 surface」误判成「已裁完」，提前解锁未交付的摘要。
                    const nodesS: number[] | null = (() => {
                      try {
                        const n = (agent?.session as { surface?: { nodes?: unknown } } | undefined)?.surface?.nodes;
                        return Array.isArray(n) ? (n as number[]) : null;
                      } catch { return null; }
                    })();
                    const promotable = np.state.items.find((it) => it.stage !== 'pre-trim'
                      || (nodesS !== null && typeof it.droppedAnchorId === 'number' && !nodesS.includes(it.droppedAnchorId)));
                    const head = promotable;
                    if (head) {
                      if (promoteContextSummary(drS, sk0, sidS, head)) {
                        clearSummaryNeedPromote(drS, sk0, sidS, head.id);
                        this.logger?.info?.('[contextless] 摘要补提升成功（内联，历史早已裁过）session=' + sk0);
                      }
                    } else if (np.state.needFile) {
                      // ★★ 2026-12-08（CodeRabbit Major）：**磁盘文件型也要过 Write-Ahead 校验**。
                      //   它同样可能是"裁剪前预写"（stage:'pre-trim'）：anchor 还在 surface 里
                      //   就说明上次压根没裁成，这时候解锁等于把未裁剪的旧摘要提前交付。
                      const fileOk = np.state.fileStage !== 'pre-trim'
                        || (typeof np.state.fileAnchor === 'number' && nodesS !== null && !nodesS.includes(np.state.fileAnchor));
                      if (!fileOk) {
                        this.logger?.debug?.('[contextless] 文件型恢复记录尚未确认裁完（anchor 仍在 surface）→ 本轮不解锁 session=' + sk0);
                      } else if (promoteContextSummary(drS, sk0, sidS)) {
                        clearSummaryNeedPromote(drS, sk0, sidS, 'file');
                        this.logger?.info?.('[contextless] 摘要补提升成功（文件，历史早已裁过）session=' + sk0);
                      } else if (!hasUnpromotedSummary(drS, sk0, sidS)) {
                        clearSummaryNeedPromote(drS, sk0, sidS, 'file');
                      }
                    } else if (np.state.items.length === 0) {
                      // 确认既无 inline 也无 needFile ⇒ 清掉空壳
                      clearSummaryNeedPromote(drS, sk0, sidS);
                    }
                  }
                } else if (np.kind === 'error') {
                  this.logger?.warn?.('[contextless] 待提升恢复文件读不出来 → 保留原文，等下回合再试 session=' + sk0);
                }
              }
            }
          } catch (e) {
            this.logger?.debug?.('[contextless] 摘要结算异常(已忽略): ' + (e instanceof Error ? e.message : String(e)));
          }
          if (segOn0 && !willConsumePending) {
            // ── 分段压缩：只压「上回合结束 → 本回合开始」这一段，更早的前缀一个字都不动 ──
            //    为什么这么做：dsh 每轮把整段上下文发出去，前缀不变才有缓存；只动尾巴才不会把缓存打掉。
            try {
              if (!Number.isFinite(currentStep) || currentStep <= 1) {
                const sessSeg = (agent as unknown as { session?: SegSessionLike } | undefined)?.session;
                const nodesSeg = sessSeg?.surface?.nodes;
                if (sessSeg && Array.isArray(nodesSeg) && nodesSeg.length > 2) {
                  const keepSeg = contextlessSegmentKeepOf(sk0);
                  // ★ 2026-11-06 主人实测纠正：边界**不能靠自记的位置**（第一次跑时它不是"上回合结束"，
                  //   而是 surface 开头 ⇒ 会从第 1 个节点开始扫，撞上一条很老的 @ 就被保护挡住，等于白跑）。
                  //   正解：边界 = **最后一条 assistant/message 之后** —— 那正好就是"上回合结束"。
                  //   每次都现算，天然自愈，也不怕重启丢状态。
                  let boundary = 1;
                  for (let i = nodesSeg.length - 1; i >= 1; i--) {
                    const sq = nodesSeg[i];
                    if (sq === undefined) continue;
                    const ev = sessSeg.eventAt?.(sq) as { type?: string } | undefined;
                    if (ev && ev.type === 'assistant/message') { boundary = i + 1; break; }
                  }
                  // 受保护：@ 我 的入站消息永不压（扩展 forceWake 同理，内容里带标记）
                  const protect = new Set<number>();
                  const from = Math.max(1, Math.min(boundary, nodesSeg.length));
                  for (let i = from; i < nodesSeg.length; i++) {
                    const sq = nodesSeg[i];
                    if (sq === undefined) continue;
                    const ev = sessSeg.eventAt?.(sq) as { type?: string; data?: unknown } | undefined;
                    if (!ev || ev.type !== 'user/message') continue;
                    const txt = JSON.stringify(ev.data ?? '');
                    if (txt.includes('(@you)') || txt.includes('"@you"')) protect.add(sq);
                  }
                  if (boundary < nodesSeg.length) {
                    // ── 先算"要留住哪些"：最近 keep 条 + （可选）价值分 ≥ 门槛的 + 受保护的 ──
                    const keepIdx = new Set<number>();
                    let kept = 0;
                    for (let k = nodesSeg.length - 1; k >= boundary && kept < keepSeg; k--) {
                      const sq = nodesSeg[k];
                      const ev = sq === undefined ? undefined : (sessSeg.eventAt?.(sq) as { type?: string } | undefined);
                      if (!ev || String(ev.type) !== 'user/message') continue;
                      keepIdx.add(k);
                      kept += 1;
                    }
                    // ★ 2026-11-06 主人定：价值分保命 —— 分数够高的消息，就算排在 N 条之外也留着
                    const scoreMin = contextlessSegmentScoreMinOf(sk0);
                    let savedByScore = 0;
                    if (typeof scoreMin === 'number' && scoreMin > 0) {
                      for (let i = boundary; i < nodesSeg.length; i++) {
                        const sq = nodesSeg[i];
                        if (sq === undefined || keepIdx.has(i)) continue;
                        const ev = sessSeg.eventAt?.(sq) as { type?: string } | undefined;
                        if (!ev || ev.type !== 'user/message') continue;
                        const sc = getSegmentScore(sessSeg, sq);
                        if (typeof sc === 'number' && sc >= scoreMin) { keepIdx.add(i); savedByScore += 1; }
                      }
                    }
                    for (const sq of protect) {
                      const idx = nodesSeg.indexOf(sq);
                      if (idx >= boundary) keepIdx.add(idx);
                    }
                    // ── 剩下的切成"连续段"（只压 user/message，不碰 assistant/tool，天然不破坏配对）──
                    const runs: Array<{ startIdx: number; endIdx: number }> = [];
                    let cur: { startIdx: number; endIdx: number } | undefined;
                    for (let i = boundary; i < nodesSeg.length; i++) {
                      const sq = nodesSeg[i];
                      const ev = sq === undefined ? undefined : (sessSeg.eventAt?.(sq) as { type?: string } | undefined);
                      const droppable = !keepIdx.has(i) && !!ev && String(ev.type) === 'user/message';
                      if (!droppable) { if (cur) { runs.push(cur); cur = undefined; } continue; }
                      cur = cur ? { startIdx: cur.startIdx, endIdx: i } : { startIdx: i, endIdx: i };
                    }
                    if (cur) runs.push(cur);
                    // ⚠️ **倒着压**：后面的段先压，前面段的下标才不会失效
                    let okCount = 0;
                    for (const r of runs.slice().sort((a, b) => b.startIdx - a.startIdx)) {
                      // eslint-disable-next-line no-await-in-loop
                      const okRun = await trimHistoryForContextless(
                        agent as unknown as { session?: { surface?: { nodes?: number[] } }; whenIdle?: () => Promise<void> },
                        keepSeg,
                        this.logger,
                        (() => { try { return this.ctx as unknown as { tokenMeter?: { estimateMessage?: (m: unknown) => number }; logger?: { info?: (s: string) => void; debug?: (s: string) => void } }; } catch { return undefined; } })(),
                        Number.isFinite(currentTurn) ? currentTurn : undefined,
                        { forceRange: r, allowRepeat: true, protectSeqs: protect },
                      );
                      if (okRun) okCount += 1;
                    }
                    this.logger?.debug?.('[contextless] 分段压缩: 段数=' + runs.length + ' 成功=' + okCount
                      + ' (boundary=' + boundary + ', keep=' + keepSeg + ', 按分保命=' + savedByScore
                      + ', 门槛=' + String(scoreMin) + ', 受保护=' + protect.size + ')');
                  } else {
                    this.logger?.debug?.('[contextless] 分段压缩: 上回合之后没有新消息，跳过');
                  }
                }
              }
            } catch (e) { this.logger?.debug?.('[contextless] 分段压缩异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }
          }
          // ── 反向同步：宿主界面切了模型 → 跟着改偏好（2026-11-08 主人要求）──
          try {
            if (!Number.isFinite(currentStep) || currentStep <= 1) {
              const recSync = this.findByAgent(agent as never) as { scope?: ChatScope; peerId?: string } | undefined;
              if (recSync?.scope && recSync.peerId) this.adoptHostModel(recSync.scope, recSync.peerId, agent);
            }
          } catch (e) { this.logger?.debug?.('[model-sync] 异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }

          // ── 已进上下文的图片链接 → 本地路径（2026-11-26 主人要求，默认关）──
          //   图片是后台下载的，组装时可能还没下完，上下文里就留下了 QQ 临时长链接。
          //   这里用 surfaceOp replace 只改**尾部**（上一回合结束之后那几条），改完永久生效。
          try {
            if (this.config.imagePathSurface === true && (!Number.isFinite(currentStep) || currentStep <= 1)) {
              const n = await replaceImagePathsInSurface(
                agent as unknown as { session?: { surface?: { nodes?: number[] } } },
                this.logger,
                Number.isFinite(currentTurn) ? currentTurn : undefined,
                { scope: 'tail' },
              );
              if (n > 0) this.logger?.info?.(`[img-path-surface] 本轮改写 ${n} 个图片链接`);
            }
          } catch (e) { this.logger?.debug?.('[img-path-surface] 异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }

          // ── 历史图片不重发（2026-11-07 主人定）──
          //   每轮第一步：把**本插件聚合出来**的图片在历史里换成文字占位，
          //   只保留「本回合新来的那几张」。别的插件/功能塞的图一律不动。
          try {
            if (this.config.imageOffload !== false && (!Number.isFinite(currentStep) || currentStep <= 1)) {
              const n = await offloadHistoryImages(
                agent as unknown as { session?: { surface?: { nodes?: number[] } } },
                this.logger,
                Number.isFinite(currentTurn) ? currentTurn : undefined,
              );
              if (n > 0) this.logger?.info?.(`[img-offload] 本轮已省略 ${n} 张历史图片`);
            }
          } catch (e) { this.logger?.debug?.('[img-offload] 异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }

          // 摘要结算已上提到上方全部裁剪之前，此处只保留固定窗口裁剪。

          if (!ctxSmartOn && !segOn0 && isContextlessActive(ctxKey0, this.config.contextlessMode)) {
            const win0 = contextlessWindowOf(sk0, this.config.contextlessWindow ?? 5);
            this.logger?.info?.('[contextless] 登记: 会话 ' + sk0 + ' 开启中, 带 @ 前 ' + win0 + ' 条 → 本轮内清理');
            // ⚠️ 2026-09-27 照宿主做法：dsh-compaction-basic 自己就是在 agent/pre-step 里
            //    `compactIfNeeded → compactRegion({ owner: 'current-turn' })` —— 即"回合开着时"追加事件。
            //    人家先前把清理放到 whenIdle() 之后（回合已结束），方向就错了；现在直接在本步执行。
            // 只在回合的第一个 step 压缩（pre-step 每 step 都触发，否则一轮压多次）
            if (!Number.isFinite(currentStep) || currentStep <= 1) {
              await trimHistoryForContextless(
                agent as unknown as { session?: { surface?: { nodes?: number[] } }; whenIdle?: () => Promise<void> },
                win0,
                this.logger,
                (() => { try { return this.ctx as unknown as { tokenMeter?: { estimateMessage?: (m: unknown) => number }; logger?: { info?: (s: string) => void; debug?: (s: string) => void } }; } catch { return undefined; } })(),
                // turn 必须是当前打开的轮次号：compaction/start 与 compaction/end 要与它一致，
                // 否则会话日志会以 SessionFormatError 写坏（实测把两个群的会话都写崩过）。
                Number.isFinite(currentTurn) ? currentTurn : undefined,
              );
            } else {
              traceContextless('跳过: 非首个 step (step=' + currentStep + ', turn=' + currentTurn + ')');
            }
          }
        } catch (e) { traceContextless('pre-step 登记异常: ' + (e instanceof Error ? e.message : String(e))); this.logger?.debug?.('[contextless] 登记异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }
        // 数据根：优先 config.dataRoot；否则从 contextless-store 反推（它 bootstrap 时绑的就是真实 dataRoot）——
        // ⚠️ 不能用 config.cwd 兜底：实测 cwd=\...\测试 而真实 dataRoot=\...\测试\dshqqbot，差一级会导致 pending 写一处读另一处。
        const dataRootSmart = this.resolveDataRootSmart();   // 数据根（提前声明：下面多处用）
        // ── 按**会话**开关动态挂载/卸载三个上下文工具（照测试插件做法：面板改了下一回合就生效）──
        //   ⚠️ 2026-10-09 修（主人实测："开无上下文模式后，回合第一轮那三个工具被移除，AI 还以为是没开"）：
        //     旧实现的两个坑叠加 ——
        //       ① `ctxSmartOn` 初值 false，且只在 `findByAgent(agent)` 反查成功时才被赋值；
        //       ② 下面却**无条件**拿 `ctxSmartOn` 去 sync ⇒ 回合**第一个 step** 反查常落空
        //          （agent↔record 映射尚未登记 / 换了 agent 实例）时，被误判成"该会话不该有工具"
        //          ⇒ sync(false) 把 context_compact/drop/memo **卸掉** ⇒ AI 那一轮调不了压缩，
        //          还会从"工具不在"反推出"这个会话没开无上下文模式"。后面 step 反查成功又挂回来 ⇒ 抖动。
        //     现在两处兜底：**反查兜底**（findByAgent 落空就用上面 findBySessionId 得到的 sk0）
        //     ＋ **未知不动**（真拿不到会话 key 就保持现状 —— 绝不因为"读不到"而卸工具）。
        try {
          const recTool = agent ? this.findByAgent(agent as never) : undefined;
          // ⚠️ 2026-10-01：rec.agentCtx 可能是空的（SessionRecord 注释："setup 竞态失败时可能缺"），
          //   而 agent.ctx 更可靠（本文件里就有 exec.agent.ctx.get('qqChannel') 的现成用法）。
          const fromRec = (recTool as unknown as { agentCtx?: unknown } | undefined)?.agentCtx;
          const fromAgent = (agent as unknown as { ctx?: unknown } | undefined)?.ctx;
          const ctxOfTool = fromRec ?? fromAgent;
          const skTool = String((recTool as unknown as { sessionKey?: unknown } | undefined)?.sessionKey ?? '').trim() || skForTool;
          const smartKnown = !!skTool;   // 拿不到 key = "还不知道"，不是"不该有"
          const smartForTool = smartKnown
            ? (isContextlessActive(skTool, this.config.contextlessMode) && contextlessSmartOf(skTool, this.config.contextlessSmart))
            : ctxSmartOn;
          ctxSmartOn = smartForTool;     // 与后面的 pending 消费/注入共用同一口径
          traceContextless('[ctxtool] on=' + String(smartForTool) + ' known=' + String(smartKnown)
            + ' fromRec=' + String(Boolean(fromRec)) + ' fromAgent=' + String(Boolean(fromAgent))
            + ' sk=' + (skTool || '(未知)'));
          // ── 2026-10-28 改造（主人定，issue #26）：**按 QQ 会话注册**，不再全局注册 + deny 剪枝 ──
          //   旧路子（10-09 起）是"插件根全局注册一次 + 每会话 restrict deny"：
          //     · 优点是注册表不动、不抖；代价是第一次 pre-step 之前无关工作区也会看到这四个名字，
          //       而且 restrict 只过滤"继承来的"工具 —— 全局层本身就是泄漏源。
          //   现在换成 per-agent 注册（与 mountChannelTools 注册 send_media 等同一条路）：
          //     · 非 QQ 会话根本不经过这里 ⇒ 天生看不到（零窗口期、零 token）；
          //     · `syncChannelScopedTools` 自带幂等状态机：状态没变就不碰注册表（同样不抖），
          //       开关一变下一 step 就重新注册（热开关保留）。
          //   ⚠️ 提示文本那半段没动：仍旧在上面按同一个 smartForTool 拼进群守则 body。
          if (ctxOfTool && smartKnown) {
            syncChannelScopedTools(ctxOfTool, {
              ctxTools: smartForTool,
              // 群管理工具跟 groupAdmin.enabled 走（此前被绑在 smart 开关上，语义不对）
              groupAdmin: this.config.groupAdmin?.enabled === true,
              // ★ 复审 A（必须）：这条 pre-step 路径漏了 config，而 claim 路径有
              //   ⇒ 两条路径算出不同的 sig（qunVisible 一个 '0' 一个 '1'）
              //   ⇒ 同一回合内每 step 都撤销+重注册工具表
              //   ⇒ 宿主每步发「工具已更新·移除/新增」（还进上下文，纯烧 token）。
              //   这恰好是 ctxScopeState 存在的理由，别把它重新激活。
              config: this.config,
              dataRoot: dataRootSmart,
              sessionKey: skTool,
            });
          } else if (!smartKnown) traceContextless('[ctxtool] 会话 key 未知 → 保持现状(不动注册表)');
          else traceContextless('[ctxtool] 两个来源都拿不到 ctx，跳过');
          traceContextless('[ctxtool-env] dataRoot=' + String(dataRootSmart) + ' sk=' + skTool);
        } catch (e) { traceContextless('[ctxtool] 动态挂载异常: ' + String(e)); }

        // ── 智能判断：消费 AI 登记的压缩/丢弃（工具只登记，真正执行在这里）──
        //    与上面的「固定 N 条 trim」互斥：智能模式开启时，固定窗口让位给 AI 自主决定。
        try {
          const recSmart = agent ? this.findByAgent(agent as never) : undefined;
          let skSmart = recSmart?.sessionKey;
          // ★ CodeRabbit 2026-11-25（Major）：**消费端要和注册端用同一个会话键**。
          //   宿主恢复出来的 QQ 会话没有 findByAgent 记录；注册端已经能用持久映射取到 key、
          //   把请求写进该 key 的 pending 文件，但原来这里仍只用 rec.sessionKey ⇒ 对这种会话
          //   skSmart 恒空 ⇒ 下面的条件不成立 ⇒ **pending 永远不执行**（工具却回"下一回合执行"）。
          //   有活跃记录时仍以记录为准；没有映射的会话保持现状。
          if (!skSmart) {
            try {
              const sidSmart = String((agent?.session as { id?: string } | undefined)?.id ?? '');
              if (sidSmart) skSmart = this.sessionKeyOfSession(sidSmart) || undefined;
            } catch { /* ignore */ }
          }
          try {
            traceContextless('[ctxsmart-diag2] sk=' + String(skSmart) + ' on=' + String(ctxSmartOn));
          } catch { /* ignore */ }
          if (skSmart) {
            ctxSmartOn = isContextlessActive(skSmart, this.config.contextlessMode)
              && contextlessSmartOf(skSmart, this.config.contextlessSmart);
          }
          // ★ CodeRabbit：**重启/回收后 `findByAgent` 全空 ⇒ ctxSmartOn 恒 false**，
          //   智能提示与自己的备忘都注不进去（连下面那段反查都没机会执行）。
          //   补一次 model-prefs 反查（与后面 `_kindKey` 同口径），有活跃记录时仍以记录为准。
          if (!ctxSmartOn) {
            try {
              const sidNow = String((agent?.session as { id?: string } | undefined)?.id ?? '');
              const keyNow = sidNow ? this.sessionKeyOfSession(sidNow) : '';
              if (keyNow) {
                ctxSmartOn = isContextlessActive(keyNow, this.config.contextlessMode)
                  && contextlessSmartOf(keyNow, this.config.contextlessSmart);
                traceContextless('[ctxsmart] 反查兜底 key=' + keyNow + ' => on=' + String(ctxSmartOn));
              }
            } catch { /* ignore */ }
          }
          // ── AI 登记的按需压缩消费（压缩成功后即刻提升摘要并在本回合注入，下回合开头按 surface 复核删盘）──
          if (ctxSmartOn && skSmart && dataRootSmart && (!Number.isFinite(currentStep) || currentStep <= 1)) {
            const req = readContextPending(dataRootSmart, skSmart, String((agent?.session as { id?: string } | undefined)?.id ?? ''));
            if (req) {
              // ★ 2026-12-08（CodeRabbit）：工具端已经能写出 `keep: 0`（全清），但这里 `|| 3`
              //   又把 0 变回 3 ⇒ **端到端等于没修**（显式全清最终还是留三条，历史不足时还会直接跳过）。
              //   显式判缺省：只有"没给"（undefined / null / NaN）才回落 3，0 原样传下去。
              // ★ 2026-12-08（M1 修）：`Number(null)` / `Number('')` / `Number(false)` 都是 0，
              //   模型传 `keep: null`（只想表达"用默认"）会被当成 **全清历史**。用 normalizeKeep 显式归一。
              const keep = req.mode === 'drop' ? 0 : normalizeKeep(req.keep, 3);
              // ★★ 2026-12-08（CodeRabbit Major）：`phase === 'promote-only'` = 上一回合**历史已经裁过**，
              //   只是摘要没能写进恢复状态（磁盘满/权限）⇒ 这里**绝不能再裁一次**，直接当"已完成"，
              //   走下面的提升分支把正文重新落盘。否则每回合裁一遍，越裁越空。
              // ★★ 2026-12-08（CodeRabbit Major · Write-Ahead）：**先落恢复状态，再动 surface**。
              //   ① pending 里带了 `droppedAnchorId` 且它已经不在 surface 里 ⇒ 上次的裁剪**已经提交**
              //      （多半是进程崩在"裁完 → 删 pending"之间）⇒ 直接当已完成，只补提升，绝不重裁。
              //   ② 真要裁的时候，`beforeCommit` 在裁剪器动任何事件**之前**被调用：
              //      先把 pending 写上 anchor、再把恢复文件（stage:'pre-trim'）落盘；
              //      任一步写盘失败就返回 false ⇒ 裁剪器直接中止，**历史一个字都没动**。
              const sidTrim = String((agent?.session as { id?: string } | undefined)?.id ?? '');
              // ★★ 2026-12-08（CodeRabbit Major）：**读不到 nodes 就返回 null，绝不回退成 []**。
              //   `[].includes(anchor)` 恒为 false ⇒ 会把"还没裁"误判成"已裁完"，
              //   于是跳过裁剪、把从未交付的摘要当成可解锁的。宁可当轮不动，也不能猜错。
              const nodesNow: number[] | null = (() => {
                try {
                  const n = (agent?.session as { surface?: { nodes?: unknown } } | undefined)?.surface?.nodes;
                  return Array.isArray(n) ? (n as number[]) : null;
                } catch (e) {
                  this.logger?.debug?.('[contextless] 读 surface.nodes 失败(按未裁处理): ' + (e instanceof Error ? e.message : String(e)));
                  return null;
                }
              })();
              const anchorGone = (a?: number): boolean => typeof a === 'number' && nodesNow !== null && !nodesNow.includes(a);
              // ★ 2026-12-08（CodeRabbit Minor）：**兼容 8f963a5 遗留在盘上的旧记录**。
              //   那一版在提升失败时会把 pending 改写成 `phase:'promote-only'` + `keep: 0`，
              //   而且**不带 droppedAnchorId** ⇒ 只按 anchor 判重会让它被当成普通请求，
              //   下回合再 keep:0 裁一次，把升级后新聊的内容全清掉。这种记录只能重试提升，绝不能重裁。
              const legacyPromoteOnly = req.phase === 'promote-only';
              const alreadyTrimmed = legacyPromoteOnly || anchorGone(req.droppedAnchorId);
              if (legacyPromoteOnly) {
                this.logger?.warn?.('[contextless] 命中旧版 promote-only 遗留记录 → 只重试提升，绝不再裁 session=' + skSmart);
              }
              if (alreadyTrimmed) {
                this.logger?.warn?.('[contextless] 检测到上一次裁剪已提交（anchor 已不在 surface）→ 跳过裁剪 session=' + skSmart);
              }
              // 本次 beforeCommit 写下的恢复文件（裁剪没提交时要回收），用来在裁剪失败后清理
              let preTrimKey: string | null = null;
              let preTrimAnchor: number | undefined;
              const done = alreadyTrimmed
                ? true
                : await trimHistoryForContextless(
                agent as unknown as { session?: { surface?: { nodes?: number[] } } },
                keep,
                this.logger,
                (() => { try { return this.ctx as unknown as { tokenMeter?: { estimateMessage?: (m: unknown) => number }; logger?: { info?: (s: string) => void; debug?: (s: string) => void } }; } catch { return undefined; } })(),
                Number.isFinite(currentTurn) ? currentTurn : undefined,
                {
                  beforeCommit: ({ anchor }) => {
                    // ★★ 2026-12-08（CodeRabbit Major）：
                    //   ① **纯 drop 不写恢复文件** —— 它没有要交付的正文，写了只会留下一个
                    //      "磁盘 .summary.txt 待提升"的标记，下回合把别的旧摘要错误解锁；
                    //   ② **先写恢复文件、再写 pending** —— 正文在恢复文件里，它是唯一的载体，
                    //      先写它才叫 write-ahead；pending 只是"这次请求还没执行"的记账。
                    const needMark = req.mode !== 'drop'
                      && (Boolean(req.summary) || hasUnpromotedSummary(dataRootSmart, skSmart, sidTrim));
                    if (needMark) {
                      const okMark = markSummaryNeedPromote(dataRootSmart, skSmart, sidTrim, req.summary ?? null, {
                        droppedAnchorId: anchor, stage: 'pre-trim',
                      });
                      if (!okMark) {
                        this.logger?.warn?.('[contextless] 裁剪前写恢复文件失败 → 中止裁剪（历史未动）session=' + skSmart);
                        return false;
                      }
                      preTrimKey = req.summary && req.summary.id ? req.summary.id : 'file';
                      preTrimAnchor = anchor;
                    }
                    const okPending = writeContextPending(dataRootSmart, skSmart, {
                      mode: req.mode, keep: req.keep, at: req.at, sessionId: sidTrim || req.sessionId,
                      summary: req.summary ?? null, droppedAnchorId: anchor,
                    });
                    if (!okPending) {
                      // 回滚刚写的恢复文件，别留下"没裁却已在等解锁"的残留
                      if (preTrimKey) clearSummaryNeedPromote(dataRootSmart, skSmart, sidTrim, preTrimKey);
                      preTrimKey = null;
                      this.logger?.warn?.('[contextless] 裁剪前写 pending 失败 → 中止裁剪（恢复文件已回滚）session=' + skSmart);
                      return false;
                    }
                    return true;
                  },
                },
              );
              // ★ 2026-12-08（CodeRabbit Major）：裁剪**没提交**（返回 false）⇒ 本次写的恢复文件作废。
              //   仅在 anchor 确实还在 surface（= 真的没裁）时才清，避免误删别的回合留下的有效记录。
              // ★ 2026-12-08：这里**重读一次当前 surface**，不要拿裁剪前拍的 `nodesNow`
              //   —— 它可能是 null（没读到），按默认 true 处理会直接清掉记录，太激进。
              //   重读也读不到 ⇒ 保守**保留**（宁可多留一条恢复记录，也不能误删正文）。
              if (!done && preTrimKey) {
                const nodesAfter: number[] | null = (() => {
                  try {
                    const n = (agent?.session as { surface?: { nodes?: unknown } } | undefined)?.surface?.nodes;
                    return Array.isArray(n) ? (n as number[]) : null;
                  } catch (e) {
                    this.logger?.debug?.('[contextless] 回收时重读 surface.nodes 失败(保守保留): ' + (e instanceof Error ? e.message : String(e)));
                    return null;
                  }
                })();
                const stillThere = nodesAfter !== null
                  && (typeof preTrimAnchor !== 'number' || nodesAfter.includes(preTrimAnchor));
                if (stillThere) {
                  clearSummaryNeedPromote(dataRootSmart, skSmart, sidTrim, preTrimKey);
                  this.logger?.debug?.('[contextless] 裁剪未提交 → 已回收本次 pre-trim 恢复记录 key=' + preTrimKey);
                } else if (nodesAfter === null) {
                  this.logger?.warn?.('[contextless] 裁剪未提交但读不到 surface → 保守保留 pre-trim 记录 key=' + preTrimKey);
                }
                preTrimKey = null;
              }
              // ★★ 2026-11-25：trimHistoryForContextless **返回 false 表示"什么都没删"**
              //   （节点数不足 / 消息数 <= keep+1 / 受保护节点挡在最前）。原来不看返回值就 clear，
              //   AI 那边看到"已登记"、历史却没动，且请求被吞掉再也不重试。
              //   现在：没删成就**保留 pending**（下一回合还会再试），并把原因记进日志。
              if (done && alreadyTrimmed && !legacyPromoteOnly) {
                // ★★ 2026-12-08（CodeRabbit Major）：**这次压根没裁，是上次的提交被认出来的** ——
                //   摘要的恢复权在裁剪前就已经交接给 need-promote（或者早就交付完毕）。
                //   这里再走一遍 promote 会：① 把已落库的摘要第二次注入模型；
                //   ② 把恢复队列里的同一份 A 再提升一次（合并成两份 A）。所以只清 pending。
                //
                //   ⚠️ 但 `legacyPromoteOnly`（8f963a5 的旧记录）**不能走这里**：
                //   那个阶段之所以写 promote-only，正是因为当时 ready 和 need-promote 都写失败了 ——
                //   pending 里是那份摘要**唯一的一份正文**，只清不提就等于永久丢弃。它必须去下面提升。
                const sidNow = String((agent?.session as { id?: string } | undefined)?.id ?? '');
                clearContextPending(dataRootSmart, skSmart, sidNow);
                this.logger?.info?.('[contextless] 该请求上次已裁完（摘要已交接恢复队列）→ 只清 pending，不再提升 session=' + skSmart);
              } else if (done) {
                // ★★ 2026-12-08（C2 / C3 / C4 / M3）：
                //   ① done === true 即无条件清 pending（绝不二次误裁）；
                //   ② promoteContextSummary 校验 sessionId 并在同会话已有未交付 ready 时合并两份正文；
                //   ③ 提升成功后立刻在本回合 dec.messages 注入（文件留到下回合开头按 surface 复核再删）。
                const sidNow = String((agent?.session as { id?: string } | undefined)?.id ?? '');
                // 旧版 promote-only 的"转存也失败"→ 不能清 pending
                let keepPendingForLegacy = false;
                const promoted = req.mode === 'drop'
                  ? false
                  : promoteContextSummary(dataRootSmart, skSmart, sidNow, req.summary);
                if (promoted) {
                  const justReady = readReadySummary(dataRootSmart, skSmart, sidNow);
                  const justReadyId = justReady?.id ?? '';
                  // ★ 2026-12-08（CodeRabbit Minor）：这里**不再立刻注入** ——
                  //   本回合后面可能还有一次提升（把 A+B 合并成新的 ready），
                  //   两次都注入的话模型会在同一条请求里收到两份 A。
                  //   注入统一放到本回合末尾（见"统一交付"那段），只读一次 ready。
                  if (justReady) {
                    this.logger?.info?.('[contextless] 压缩成功 → 摘要已就绪，本回合末尾统一交付 session=' + skSmart);
                  }
                  // ★ 2026-12-08（CodeRabbit Major）：**只清本次提升成功的那一项**，
                  //   别整文件清空 —— 恢复文件里可能还躺着别的还没提升成功的摘要。
                  // ★ 2026-12-08：无 `id` 的内联摘要（靠指纹兜底的那种）不能退化成 `'file'`，
                  //   否则会顺手把另一份磁盘 `.summary.txt` 的 needFile 标记清掉。
                  //   优先用刚提升出来的 ready 记录里的 id。
                  const doneKey = req.summary ? (req.summary.id || justReadyId) : 'file';
                  if (doneKey) clearSummaryNeedPromote(dataRootSmart, skSmart, sidNow, doneKey);
                } else if (legacyPromoteOnly) {
                  // ★★ 2026-12-08（CodeRabbit Bug）：旧版 `phase:'promote-only'` 记录 —— 正文**只在 pending 里**
                  //   （当年就是因为 ready 和 need-promote 都写失败才退化成这样）。
                  //   提升失败时必须先把它转存成恢复文件，**转存成功才允许清 pending**；
                  //   转存也失败就保留 pending，下回合再来 —— 否则等于把唯一一份正文永久删掉。
                  const okMark = markSummaryNeedPromote(dataRootSmart, skSmart, sidNow, req.summary ?? null, {});
                  if (!okMark) {
                    keepPendingForLegacy = true;
                    this.logger?.warn?.('[contextless] 旧版 promote-only 提升失败且转存失败 → 保留 pending 下回合再试 session=' + skSmart);
                  } else {
                    this.logger?.info?.('[contextless] 旧版 promote-only 已转存为恢复记录 → 可清 pending session=' + skSmart);
                  }
                } else if (req.mode !== 'drop' && (req.summary || hasUnpromotedSummary(dataRootSmart, skSmart, sidNow))) {
                  // ★★ 2026-12-08（Write-Ahead 改造后）：恢复文件**在裁剪之前就已经落盘**（stage:'pre-trim'），
                  //   所以这里提升失败也不用再写任何兜底 —— 正文丢不了，下回合只重试提升。
                  //   更不用把 pending 改写成 promote-only（那个设计已经删掉，pending 只存"未执行的请求"）。
                  this.logger?.warn?.('[contextless] 摘要提升失败 → pre-trim 记录留在盘上，下回合只重试提升 session=' + skSmart);
                }
                if (!keepPendingForLegacy) clearContextPending(dataRootSmart, skSmart, sidNow);
                this.logger?.info?.('[contextless] 已执行 AI 登记的 ' + String(req.mode) + '（keep=' + keep + ', session=' + skSmart + '）');
              } else {
                this.logger?.warn?.('[contextless] AI 登记的 ' + String(req.mode) + ' 本轮没能生效（可删内容不足），保留 pending 下回合重试: session=' + skSmart);
                traceContextless('[ctxsmart] pending 未生效，保留: mode=' + String(req.mode) + ' keep=' + keep);
              }
            }
          }
        } catch (e) { this.logger?.debug?.('[contextless] 消费 pending 异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }
        // ── 统一交付（2026-12-08）：本回合所有提升都做完了，才读一次 ready 注入。 ──
        //   ⚠️ 文件**先不删**：下一回合开头按 surface 里的 `[ctxsum:<id>]` 复核，
        //      确认真的落库了才删 —— 本回合万一被取消（宿主丢弃这批消息）还能重注。
        try {
          const drD = this.resolveDataRootSmart();
          const sidD = String((agent?.session as { id?: string } | undefined)?.id ?? '');
          let skD = '';
          try { const recD = agent ? this.findByAgent(agent as never) : undefined; skD = String(recD?.sessionKey ?? ''); } catch { /* ignore */ }
          if (!skD && sidD) { try { skD = this.sessionKeyOfSession(sidD); } catch { /* ignore */ } }
          if (skD && drD && (!Number.isFinite(currentStep) || currentStep <= 1)) {
            const readyD = readReadySummary(drD, skD, sidD);
            if (readyD) {
              const mkD = '[ctxsum:' + readyD.id + ']';
              if (!summaryInSurface(agent, mkD)) {
                injectContextSummaries(readyD.text, mkD, dec, p, this.logger);
                this.logger?.info?.('[contextless] 摘要已在本回合统一交付（下回合按 surface 复核）session=' + skD);
              }
            }
          }
        } catch (e) { this.logger?.debug?.('[contextless] 统一交付异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }
        const globalRules = this.readLiveGroupPromptForNs(ns);
        // ★ 单会话群守则（2026-12-14 需求 B）：在全局守则之上叠一层会话级覆盖。
        //   ⚠️ 只合并 `groupPrompt`，不动下面的 FIXED_CHANNEL_CONTEXT / refCtx ——
        //      那两块是机器人基础渠道协议（@人语法 / 富媒体标记 / 引用写法），
        //      覆盖掉会直接坏功能。
        //   `recMemo` 提前到这里算：它和下面的小传注入用的是同一个 findByAgent 结果，
        //      多算一次会多一次线性查找（pre-step 是热路径）。
        const recMemo = agent ? this.findByAgent(agent as never) : undefined;
        // ★ 2026-12-14 复审修（CodeRabbit）：宿主恢复的会话要兜底反查 sessionKey。
        //   重启 / 空闲回收后由 `resumeHostAgent` 恢复的 QQ 会话**不在 this.sessions 里**，
        //   `findByAgent` 返回 undefined ⇒ 已保存的 override/append 会静默失效、回落全局。
        //   而后面 `isQqBoundSession` 仍能靠 `sessionKeyOfSession` 认出它（同一套反查），
        //   所以这里也用同一个兜底；查不到归属仍返回空串（不影响"不读取会话配置"的语义）。
        const sidForPrompt = String(
          (agent as { session?: { id?: unknown } } | undefined)?.session?.id ?? '',
        );
        const sessionKeyForPrompt = String(
          recMemo?.sessionKey || (sidForPrompt ? this.sessionKeyOfSession(sidForPrompt) : '') || '',
        );
        let sessionPromptEntry = sessionKeyForPrompt
          ? getSessionPrompt(
              this.resolveDataRootSmart(),
              { appId: this.config.appId, ns },
              sessionKeyForPrompt,
            )
          : undefined;
        // 话题线程子会话（isolated 模式）若自身未单独配群守则，自动继承父群的单会话守则
        // （含重启后 Web 直连恢复、recMemo 尚未建档或缺少 platformRef 的场景：兜底查 known-chats.jsonl）
        if (!sessionPromptEntry || !sessionPromptEntry.enabled) {
          let threadParentId = recMemo?.isThread ? recMemo.parentPeerId : undefined;
          if (!threadParentId && sessionKeyForPrompt) {
            const parsed = parseSessionKey(sessionKeyForPrompt);
            if (parsed && parsed.scope === 'group') {
              const persisted = this.lookupKnownThreadParent('group', parsed.peerId);
              if (persisted.isThread && persisted.parentPeerId) {
                threadParentId = persisted.parentPeerId;
                if (recMemo) {
                  recMemo.isThread = true;
                  recMemo.parentPeerId = persisted.parentPeerId;
                }
              }
            }
          }
          if (threadParentId) {
            const parentPromptKey = this.sessionKey('group', threadParentId);
            const parentEntry = getSessionPrompt(
              this.resolveDataRootSmart(),
              { appId: this.config.appId, ns },
              parentPromptKey,
            );
            if (parentEntry && parentEntry.enabled) {
              sessionPromptEntry = parentEntry;
            }
          }
        }
        // ★ 2026-12-15 主人定（独立成块）：**追加模式**的单会话守则独立成块（照小传/智能压缩的写法），
        //   **只有覆盖模式**才替换群守则 body 里的全局守则。
        //   （composeRules 不再用于此处 —— 它会把 append 拼进全局守则 body，正是要拆掉的旧行为）
        const sessionOn = !!(sessionPromptEntry && sessionPromptEntry.enabled);
        const sessionMode = sessionOn ? sessionPromptEntry!.mode : '';
        const sessionText = sessionOn ? String(sessionPromptEntry!.text ?? '').trim() : '';
        const rules = (sessionMode === 'override') ? sessionText : String(globalRules ?? '').trim();
        const sessionAppendText = (sessionMode === 'append') ? sessionText : '';
        // 引用消息指令(2026-09-13 主人定): 开关关闭时不注入
        const refCtx = this.config.messageReference === false ? '' : REFERENCE_CONTEXT;
        // 群友小传(2026-09-13 主人定): 复用这条**已验证**的 pre-step 注入通道 ——
        //   ctx.systemPrompt.context() 那条在新宿主上没生效(无日志), 走这里最稳(群守则就是这么注入的)。
        //   TTL 90s: inbound 算好的那一行过期就自动不再注入。
        // ⚠️ 2026-11-10 修：小传按会话隔离 —— 只取**本会话**那一条，否则会串群
        const memoKey = recMemo?.sessionKey ?? '';
        let memoLine = '';
        // ★ 2026-11-10 主人指正：**逐行判重**，不是拿整段的前 40 字符当指纹 ——
        //   那样"后面新想起来的条目"会被前缀误判成"已注入过"，永远进不来。
        let memoPick = memoKey ? takePendingMemo(memoKey) : undefined;
        // ★ 2026-11-11 主人定：**web（非 QQ）会话也要注入小传** —— 那种会话里能打字的只有主人，
        //   所以直接取主人白名单的**第一位**（owners 可能有多个，第一个就是主人本人）。
        //   QQ 会话走入站算好的候选（按发言者），web 会话走这里（按主人）。
        // ★ 2026-11-11 修：**QQ 会话里从 web 直发的回合**也要有兜底 ——
        //   那种回合没有入站候选（`memoPick` 为空），但说话的是主人 ⇒ 同样按 `owners[0]` 取。
        //   原来条件写成 `!memoPick && !recMemo`，把"QQ 会话 + web 直发"整类漏掉了。
        // ★ 2026-11-11 主人追问「纯 web 会话怎么也注入小传」——
        //   小传是**QQ 群里的记忆**，不该漫到跟 QQ 无关的会话里去。
        //   默认只在「QQ 绑定会话」（含在 web 界面打开的 QQ 会话）注入；
        //   真要给纯 web 会话也注入，开设置项 `peopleMemoInWeb`（默认 false）。
        // ★★ 2026-11-28（CodeRabbit 审核 #97）：**判据必须扛得住进程重启**。
        //   原来只有两条，都不持久：
        //     ① `recMemo`（`findByAgent`）只查 `this.sessions` —— **纯内存 Map，重启即空**；
        //     ② `findKeyBySessionId` 只查 `sessionIds` 映射 —— 而**普通建档路径根本不写这条映射**
        //        （全库只有 fork / forceNew / create 失败轮换三处写）。
        //   **实测本机 model-prefs.json：8 个 QQ 会话（sessionCfg）只有 6 条映射**，缺的两个群
        //   重启后在 web 里打开就会被判成"非 QQ" ⇒ 群守则 / 智能提示 / 备忘 / LaTeX 一并丢失
        //   （它们在 1.13.30 之前对 QQ 会话是**无条件注入**的，所以这是回归）。
        //   改用 `findKeyBySessionIdOrDerived()`：映射查不到时，再拿 `sessionCfg` 的每个 key
        //   算派生 id 比一遍（`sessionCfg` 的写入点全在 QQ 的 getOrCreate 路径上，纯 web 进不去）。
        //   两路合计覆盖 8/8；派生算出的两个 id 在 `~/.dsh/sessions/` 下都找到了真实会话目录。
        const isQqBoundSession = !!recMemo || (() => {
          try {
            const sid0 = String((agent?.session as { id?: string } | undefined)?.id ?? '');
            return !!sid0 && !!this.sessionKeyOfSession(sid0);
          } catch { return false; }
        })();
        const allowWebMemo = (this.config as { peopleMemoInWeb?: boolean }).peopleMemoInWeb === true;
        if (!memoPick && (!isQqBoundSession && !allowWebMemo)) {
          // 纯 web 会话 + 没开开关 → 不注入，直接跳过
        } else if (!memoPick) {
          try {
            const owners = Array.isArray((this.config.groupAdmin as { owners?: unknown } | undefined)?.owners)
              ? ((this.config.groupAdmin as { owners: string[] }).owners)
              : [];
            const ownerId = String(owners[0] ?? '').trim();
            if (ownerId) {
              // 用本批最新一条用户文本当检索 query（按话题挑最相关的 1~2 行）
              let q = '';
              for (let k = dec.messages.length - 1; k >= 0; k--) {
                const mm = dec.messages[k] as { role?: string; content?: { type?: string; text?: string }[] };
                if (mm?.role !== 'user') continue;
                const t = String(mm.content?.[0]?.text ?? '');
                if (t && !/^<(system-reminder|system)/.test(t)) { q = t.slice(0, 200); break; }
              }
              const cfgIm = this.config as ImQQBotConfig & { transport?: string; platform?: string; officialSatoriId?: string };
              const allowAutoBind = cfgIm.transport !== 'official-im'
                || cfgIm.platform === 'qq'
                || String(cfgIm.officialSatoriId ?? '').startsWith('qq:');
              const r = await recallLines(dataRootOf(this.config), ownerId, q, undefined, 2, {
                stickerDir: stickerDirOf(this.config),
                autoBind: allowAutoBind,
                allowNameFallback: allowAutoBind,
                isOwner: owners.length === 1,
              });
              if (r.lines.length > 0) {
                memoPick = { name: '主人', lines: r.lines.map((l) => l.replace(/^-\s*/, '')) };
              }
            }
          } catch { /* web 侧小传失败不影响主链 */ }
        }
        if (memoPick && memoPick.lines.length > 0) {
          let seenText = '';
          try {
            seenText = dec.messages.map((m: unknown) => String((m as { content?: { text?: string }[] })?.content?.[0]?.text ?? '')).join('\n');
            if (agent?.session?.surface?.nodes && agent.session.eventAt) {
              for (const seq of agent.session.surface.nodes) {
                const ev = agent.session.eventAt(seq) as { type?: string; data?: { content?: { text?: string }[] } } | undefined;
                if (ev?.type === 'user/message') seenText += '\n' + String(ev.data?.content?.[0]?.text ?? '');
              }
            }
          } catch { /* 扫描失败 → 视为都没见过，宁可多注一次 */ }
          // 每一行单独判：这一行已经在上下文里了就不再带；没见过的带上
          const fresh = memoPick.lines.filter((l) => {
            const probe = l.slice(0, 24);            // 单行指纹（比整段前缀可靠得多）
            return probe.length > 0 && !seenText.includes(probe);
          });
          if (fresh.length > 0) {
            memoLine = `[人家记得的 ${memoPick.name}: ${fresh.join(' / ')}]`;
          }
        }
        // ── 智能判断模式：提示 + 备忘（单独算一段，**不受群守则体是否为空影响**）──
        //    ⚠️ 原来是挂在 `if (!body) return decision;` 之后的 —— 群守则体为空时直接早退，
        //       注入根本没机会执行（2026-10-01 实测：AI 反馈"没有任何一条要求我判断是不是同一个话题"）。
        let ctxSmartText = '';
        let selfMemoText = '';
        let selfMemoKey = '';
        /** 备忘**读取是否成功**（CodeRabbit：区分「读到空」=用户清空 与 「读失败」=不能作废现有备忘） */
        let selfMemoOk = false;
        try {
          // ⚠️ 2026-10-01：靠「这个 turn 注过没有」去重 —— 原来用 step<=1 判，实测仍会一回合注两份
          //   （宿主每 step 都触发，且 currentStep 未必从 1 递增）。
          // ★ 终版判据：本批 messages 里已有「话题判断」块就不再注 ——
          //   同一回合内 step2 的 messages 必然带着 step1 注入的那份，因此一定拦得住（比按 turn 可靠）。
          // ★★★ 2026-10-01 最终解：**替换式注入** —— 不赌任何时序判据，改为"每次注之前先剔掉旧的同类块"，
          //   这样无论宿主触发多少次（实测每次工具往返都触发），上下文里恒定只有 1 份。
          //
          // ★★ 2026-11-21 主人指出：备忘原来**和群守则拼在同一条 body 里**，而那条的去重只比群守则指纹
          //   ⇒ 群守则不变时，备忘改了也**永远不会重新注入**（模型看到的始终是最老那份备忘）。
          //   现在拆开：固定提示继续跟 body 走；**备忘独立成块**（`qqbot:self-memo`），自己判自己的重。
          if (ctxSmartOn && dataRootSmart) {
            const recM = agent ? this.findByAgent(agent as never) : undefined;
            let skM = recM?.sessionKey;
            if (!skM) {
              // 重启/回收后 findByAgent 查不到宿主恢复的会话 ⇒ 用 model-prefs 反查（同会话类型注入那套）
              try {
                const sidNow = String((agent?.session as { id?: string } | undefined)?.id ?? '');
                skM = sidNow ? this.sessionKeyOfSession(sidNow) : '';
              } catch { /* ignore */ }
            }
            if (skM) {
              selfMemoKey = skM;
              const mr = memoForInject(dataRootSmart, skM);
              selfMemoOk = mr.ok;
              const memo = mr.text.trim();
              if (CTX_SMART_REMINDER) ctxSmartText = '<system-reminder>\n' + CTX_SMART_REMINDER + '\n</system-reminder>';
              if (memo) selfMemoText = memo;
            }
          }
        } catch (e) { this.logger?.debug?.('[contextless] 组装智能提示异常(已忽略): ' + (e instanceof Error ? e.message : String(e))); }
        // ★ 2026-10-26 修（性能 bug，外部作者 wuwo1979 实测上报）：
        //   去重指纹原来用 CTX_SMART_REMINDER，但该串**只在 contextlessSmart 开启时才进 body**
        //   （默认 false）⇒ 谓词连"自己刚注入的那条"都判不中 ⇒ skipGroupRules 永不置位
        //   ⇒ 每个 pre-step 都重注整段群守则(~1910 字符)，副本作为 user/message 留在 surface
        //   里被长期重放，每步都在白烧 token。
        //   改用**群守则内容指纹**判重：内容没变就不再注；群守则改了会自动重注一次。
        // ★ 2026-12-14 修（需求 B · 单会话群守则）：
        //   原来用 `rulesFp = (rules||FIXED).slice(0, 60)` 当指纹，有两个真问题：
        //     ① **只截前 60 字符** ⇒ 用户改的是第 61 字之后的内容时，指纹不变 ⇒ 不会重注 ⇒ 改了不生效；
        //     ② 正序 `some()` 在 **A→B→A 回退** 时会命中更早的 A ⇒ 跳过重注 ⇒
        //        模型最后看到的是 B 而不是改回来的 A。
        //   改成：拿**完整 text**（含 `<system-reminder>` 包装）与「最后一条」严格相等比对。
        //   0 额外 token、支持改任意位置、支持 A→B→A 回退、老会话零重复注入。
        // ★ 2026-10-01 正解：把「话题判断 + 备忘」拼进群守则这条 body —— 与它**共用同一套去重**
        //   （下面的 inBatch + surface 历史比对）。人家先前的独立注入靠 step/turn/时间窗判重，
        //   在"同回合多次请求"下全部失效（surface 要回合结束才提交），实测份数 2→3→5 只增不减。
        // ★ 2026-10-02（主人定）：把智能提示当成**第二个群守则** —— 拼进 body、共用它的去重。
        //   备忘会逐轮变化，所以下面的去重只比对固定部分（CTX_SMART_REMINDER），不受备忘影响。
        // ⚠️ 2026-11-10 修：memoLine **不能拼进 body** —— body 会被"群守则已在上下文里"的去重整体跳过
        //   （skipGroupRules），于是小传从此再也注不进去。小传单独成块，自己判自己的重。
        // ★ 2026-12-15 主人定：**三块独立、各自判重**（手册铁律：不同注入内容绝不共 use 同一条 body）：
        //   · qqbot:channel-context = FIXED_CHANNEL_CONTEXT + refCtx（硬编码，几乎不变）
        //   · qqbot:group-rules     = rules（全局守则；override 时已被单会话守则替换）
        //   · qqbot:session-prompt  = **追加模式**的单会话守则（独立块，照小传/智能压缩那套写法）
        const fixedBody = [FIXED_CHANNEL_CONTEXT.trim(), refCtx.trim()].filter(Boolean).join('\n\n');
        const rulesBody = rules.trim();
        const appendBody = sessionAppendText.trim();

        /** 上下文里「同 kind 的最后一条」的文本（本批倒序 → surface 倒序）；没有则 '' */
        const ctxLast = (kind: string): string => {
          const dm = dec.messages ?? [];
          for (let i = dm.length - 1; i >= 0; i -= 1) {
            const mm = dm[i] as {
              source?: { kind?: string; ns?: string };
              content?: { type?: string; text?: string }[];
            };
            if (mm?.source?.kind !== kind) continue;
            if (mm.source.ns !== ns) continue;
            return String(mm.content?.[0]?.text ?? '');
          }
          if (agent?.session?.surface?.nodes && agent.session.eventAt) {
            const seqs = agent.session.surface.nodes;
            for (let i = seqs.length - 1; i >= 0; i -= 1) {
              const seq = seqs[i];
              if (seq === undefined) continue;
              const ev = agent.session.eventAt(seq) as
                | { type?: string; data?: { source?: { kind?: string; ns?: string }; content?: { type?: string; text?: string }[] } }
                | undefined;
              if (ev?.type !== 'user/message') continue;
              if (ev.data?.source?.kind !== kind) continue;
              if (ev.data.source.ns !== ns) continue;
              return String(ev.data.content?.[0]?.text ?? '');
            }
          }
          return '';
        };
        const blockText = (b: string): string => `<system-reminder>\n${b}\n</system-reminder>`;
        const toBlock = (kind: string, t: string): Record<string, unknown> => ({
          role: 'user',
          id: randomUUID(),
          content: [{ type: 'text', text: t }],
          source: { kind, form: 'instructions', ns },
        });

        // ★ 2026-12-15 复审修（兔子 Major + Gemini/反重力）：
        //   三块拆开后「块变空」= 撤销，必须补一条**作废声明** ——
        //   否则 append→跟随全局 / override 留空 / append→override 时，
        //   历史里旧的守则块会被模型继续执行（拆块前靠合并 text 变化触发重注，拆后没了）。
        //   声明用回同一个 kind；下回合 ctxLast === 它 → 自动跳过，只注一次。
        const CLEAR_GROUP_RULES = blockText('（本会话已清空群守则 —— 后续不再执行此前注入的群守则；渠道基础协议（@人 / 富媒体 / 引用）仍然有效。）');
        const CLEAR_SESSION_PROMPT = blockText('（本会话的附加群守则已取消 —— 后续不再执行此前注入的本会话附加守则。）');

        const lastFixed = ctxLast('qqbot:channel-context');
        const lastRules = ctxLast('qqbot:group-rules');
        const lastAppend = ctxLast('qqbot:session-prompt');

        const fixedText = fixedBody ? blockText(fixedBody) : '';
        const rulesText = rulesBody ? blockText(rulesBody) : (lastRules ? CLEAR_GROUP_RULES : '');
        const appendText = appendBody ? blockText(appendBody) : (lastAppend ? CLEAR_SESSION_PROMPT : '');
        if (!fixedText && !rulesText && !appendText) return decision;

        const skipFixed = !fixedText || lastFixed === fixedText;
        const skipGroupRules = !rulesText || lastRules === rulesText;
        const skipAppendPrompt = !appendText || lastAppend === appendText;
        const fixedDesired = fixedText && !skipFixed ? toBlock('qqbot:channel-context', fixedText) : undefined;
        const desired = rulesText && !skipGroupRules ? toBlock('qqbot:group-rules', rulesText) : undefined;
        const appendDesired = appendText && !skipAppendPrompt ? toBlock('qqbot:session-prompt', appendText) : undefined;
        // ⚠️ 2026-09-27 撤除：「无上下文模式」不能在这个钩子里实现 —— 这里 payload/decision 的 messages 是
        //   "本步从收件箱取出的新消息"（见 dsh-agent runtime-types: "messages removed from the inbox for this step"），
        //   不是"发给模型的完整上下文"。在此裁剪只会把用户刚发的话删掉（实测：模型只收到 system-reminder 后空转 abort）。
        //   "清历史"的正确机制是会话 surface 的 shadow/compaction（见 dsh-compaction-basic 的 shadowedSeqs），
        //   待按该机制另行实现。

        // ★ 2026-11-11 主人定：**非 QQ 会话（在 DSH 宿主里直接打字）**要在正文开头拼一句说明，
        //   让模型一眼看出"这条是主人在宿主界面亲自发的"，而不是 QQ 里转进来的。
        //   为什么不放 system prompt：那条会**常驻**，之后所有回合都会被误当成"当前这条是主人直发"。
        //   这里只改**本条待发的用户消息**（一次性），只动 text 块；图片/文件/语音一律不碰。
        //   去重：已经带标记的不再重复拼（万一同一 message 被多次经过）。
        // ★ 2026-11-13 主人改：**判定从「按回合」改成「按条」**。
        //   旧实现看 `record.turnOrigin`（QQ 入站置 'qq'、turn/end 清空）⇒ 主人 web 打的那条只要和
        //   群友消息被收进同一回合，整回合就被跳过、标记全丢（11-13 实测大量丢失，见 §11.40）。
        //   新判据 = 宿主「用户 RPC 提示词」的正式字段：`source.kind === 'user' && typeof source.rpcId === 'string'`
        //   （web/桌面界面输入由 dsh-api-session-controller 构造，必带 rpcId + clientTimeZone，宿主类型表里
        //     叫 'user-rpc' 变体；QQ 入站 / 插件注入 / agent.inject 全是裸 {kind:'user'} 或自己的 kind ⇒ 不会命中）。
        //   ⚠️ turnOrigin 本身别删 —— outbound 的 webTurnSilent 还在用它。
        // ★ 2026-11-11 主人纠正：**只给「QQ 绑定的会话」加标记** ——
        //   纯 web 会话（agent preset 自己开的、不属于任何 QQ peer）跟插件没关系，绝不能改它的正文。
        // ★★ 2026-11-28：这里原来另算了一份 `isQqSessionByPrefs`（recMemo 为空时再反查一次），
        //   代数上**恒等**于 `isQqBoundSession` —— 那个判据已经扛重启（见上面的
        //   `findKeyBySessionIdOrDerived`），所以直接复用，避免同一语义两份逻辑
        //   以后改一处忘另一处（铁律 11 的同一类问题，只是反向：能合就别留副本）。
        // ★ 2026-11-26（主人方案）：**pre-step 兜底** —— 把本步新消息里的 QQ 图片 URL 换成本地路径。
        //   为什么在这里：图片下载是后台 fire-and-forget（不阻塞入站），消息组装时可能还没下完；
        //   而 `dec.messages` 是「本步从收件箱取出的新消息」，正是**上下文已就位、回合正要开始**的那一刻。
        //   在这儿查 image-path-cache，下完几张就换几张，没下完的原样留着（回退 QQ 链接）。
        //   ⚠️ 2026-11-26（审核 S8 更正）：这段改写**会进 session** —— 宿主 agent-loop 的 step()
        //   会把 decision.messages 逐条 `session.append('user/message', …, {surfaceOp:'append'})`。
        //   所以是"一次性改写并落库"，不是"只改副本"。副作用：本地路径日后若被图片回收删掉，
        //   原 QQ 链接已不可恢复 —— 这也是它虽不带开关、仍要尽量收窄范围的原因。
        try {
          let imgReplaced = 0;
          // 防御：只扫前 24 条（`dec.messages` 正常只有 1~3 条；真遇到大批量也不至于卡住热路径）
          const IMG_SCAN_MAX = 24;
          let scanLeft = IMG_SCAN_MAX;
          dec.messages = dec.messages.map((m: unknown) => {
            if (scanLeft-- <= 0) return m;
            const mm = m as {
              role?: string;
              content?: Array<{ type?: string; text?: string }>;
            };
            if (!mm || mm.role !== 'user' || !Array.isArray(mm.content)) return m;
            let msgChanged = false;
            const nc = mm.content.map((c) => {
              if (!c || c.type !== 'text' || typeof c.text !== 'string') return c;
              // 只碰含 QQ 图片下载链接的文本块，其他内容一律不动
              if (!/multimedia\.nt\.qq\.com\.cn|qq\.com\/download/i.test(c.text)) return c;
              let blockChanged = false;
              // ⚠️ 字符类必须排除 `]`/`>`/中文标点：本仓库图片占位是 `[图片: <url>]`，
              //   用 `[^\s)]` 会把 `]` 与紧跟的正文一起吃掉（审核 M1）。
              // CodeRabbit PR #93：外层只判断「整段里有没有 QQ 图片域名」，但下面这个回调会对块里
              // **每个** https 链接调 lookupImagePath，而它的 stableKey 只看 fileid 前 40 字符
              // → 普通链接可能误命中缓存。所以回调内先校验主机，非 QQ 图片链接原样返回。
              const isQqImageUrl = (x: string): boolean =>
                /^https:\/\/(?:multimedia\.nt\.qq\.com\.cn|qq\.com)\/download/i.test(x);
              const replacedText = c.text.replace(/https:\/\/[^\s)\]}>"'，。；！？、【】（）《》]+/g, (u: string) => {
                if (!isQqImageUrl(u)) return u;
                const local = lookupImagePath(u);
                if (!local) return u;
                imgReplaced++;
                blockChanged = true;
                return local;
              });
              if (!blockChanged) return c;
              msgChanged = true;
              return { ...c, text: replacedText };
            });
            return msgChanged ? { ...mm, content: nc } : m;
          });
          if (imgReplaced > 0) {
            this.logger?.debug?.(`[img-path] pre-step 替换 ${imgReplaced} 个图片 URL → 本地路径`);
          }
        } catch { /* 替换失败不影响本步 */ }

        if (isQqBoundSession) {
          const DIRECT_MARK = '【主人在 DSH 宿主界面直接发送】';
          let marked = 0;
          // ★ 2026-12-18：freshWebDirect = 本批里**第一次见到**的 user-rpc 消息数（按消息 id / rpcId 判定，重试/重放带入的旧消息不算）。
          //   主人定：主人在场就不限制插话 —— 同批混有群友消息、或插进别人正在跑的回合，都照样按界面直发处理。
          let freshWebDirect = 0;
          try {
            dec.messages = dec.messages.map((m: unknown) => {
              const mm = m as {
                role?: string;
                source?: { kind?: string; rpcId?: unknown };
                content?: Array<{ type?: string; text?: string }>;
              };
              if (!mm || mm.role !== 'user') return m;
              // ★ 只认「界面直发」：宿主 user-rpc 变体（kind=user ＋ rpcId 字符串）。
              //   QQ 入站 / 群守则 / 小传 / 提问回执 / 定时任务注入 都不是这个形状 ⇒ 一律不动。
              if (mm.source?.kind !== 'user' || typeof mm.source.rpcId !== 'string') return m;
              // 新旧判定按消息 id / rpcId（重放的同一条不重复计数）；正文前缀只用于避免重复加标记
              const rawId = typeof (mm as { id?: unknown }).id === 'string' ? String((mm as { id: string }).id).trim() : '';
              const rawRpc = String(mm.source.rpcId ?? '').trim();
              // 两者都空时不生成固定键（否则第一条之后全部被判重放），空键一律按新消息处理
              const msgKey = rawId ? `id:${rawId}` : rawRpc ? `rpc:${rawRpc}` : '';
              if (this.noteWebDirectMsgKey(msgKey)) freshWebDirect++;
              const alreadyMarked = Array.isArray(mm.content)
                && mm.content.some((c) => c?.type === 'text' && typeof c.text === 'string' && c.text.startsWith(DIRECT_MARK));
              if (!Array.isArray(mm.content)) return m;
              const i = mm.content.findIndex(
                (c) => c?.type === 'text' && typeof c.text === 'string' && !c.text.startsWith(DIRECT_MARK),
              );
              if (i < 0 || alreadyMarked) return m;
              const nc = mm.content.slice();
              const base = nc[i] ?? { type: 'text' };
              nc[i] = { ...base, text: `${DIRECT_MARK}${String(base.text ?? '')}` };
              marked++;
              return { ...mm, content: nc };
            });
            // ★ 主人在 DSH 宿主界面直接发送的回合：放行本回合主人权限（含扩展 env.user.isOwner 与租约期内的 qq_panel_manage）
            const sidDirect = sessionIdOf(agent?.session) || String(recMemo?.sessionId ?? '').trim();
            const turnNo = Number.isFinite(currentTurn) ? currentTurn : undefined;
            const ownersDirect = normalizeOwners(this.config.groupAdmin?.owners);
            const ownerId = ownersDirect[0];
            // ★ 2026-12-18 主人定：Web 直发本质是「这句话是主人在自己机器上打的」，**不依赖主人白名单**。
            //   配了 owners 时归属记为 owners[0]；没配时记为哨兵 WEB_DIRECT_ACTOR（仅用于「本回合仍是界面直发」的同源校验）。
            const actorId = ownerId || WEB_DIRECT_ACTOR;
            if (sidDirect && freshWebDirect > 0) {
              this.markWebDirectTurn(sidDirect, turnNo);
              if (recMemo) {
                // 身份与权限同源：本回合归属改绑主人（或哨兵），与 QQ 侧「主人亲自插话即中途授意」同口径（防 openid/isOwner 分裂）
                recMemo.turnSenderId = actorId;
                if (this.hasActiveOrInFlightPanelLease(recMemo.scope, recMemo.peerId)) {
                  recMemo.panelTurnAuthorized = true;
                }
                // 先占位「宿主已发车」：并发 QQ 入站走插话（inject）进当前回合，而不是把 Web 回合当空闲清掉标记
                if (recMemo.turnDispatched !== true) markTurnDispatched(recMemo, Date.now());
              }
            } else if (sidDirect && this.webDirectTurnSessions.has(sidDirect)) {
              const ent = this.webDirectTurnSessions.get(sidDirect)!;
              const newTurn = turnNo !== undefined && ent.turn !== undefined && turnNo !== ent.turn;
              if (newTurn) {
                // 已进入新回合却没有新的界面直发（绕过了空闲派发清理的后台唤醒 / 其它 followup）⇒ 撤销，
                //   并同步清掉上一轮留在记录上的主人归属与面板授权（否则新回合仍会继承）
                this.clearWebDirectTurn(sidDirect);
                if (recMemo) {
                  recMemo.panelTurnAuthorized = false;
                  recMemo.turnSenderId = undefined;
                }
              } else {
                ent.at = Date.now();   // 同一回合后续 step：续期（长工具回合不被 TTL 误清）
              }
            }
            if (marked > 0) {
              const sidNow = sidDirect || '?';
              this.logger?.info?.(`[web-direct] 已给 ${marked} 条界面直发消息加"主人直发"标记 (session=${sidNow})`);
              diagWrite('web-direct', `已加标记 n=${marked} session=${sidNow}`);
            }
          } catch { /* 改写失败不影响主链 */ }
        }

        // 先剔掉本批里已有的同类块（注入块会进事件、逐轮累积 ⇒ 用替换而不是追加）
        const _baseMsgs = _stripOldCtxSmart(dec.messages as unknown[]) as typeof dec.messages;
        // at 是按原数组算的：剔除后重新定位插入点（紧跟 claimed 之后）
        const _claimedSet = new Set(Array.isArray(p.messages) ? (p.messages as unknown[]) : []);
        let _at2 = 0;
        for (let k = _baseMsgs.length - 1; k >= 0; k--) { if (_claimedSet.has(_baseMsgs[k])) { _at2 = k + 1; break; } }
        const extraAll: unknown[] = [];
        // 小传：独立注入块（自己的 source kind + 自己的去重；不受群守则跳过影响）
        if (memoLine) {
          extraAll.push({
            role: 'user',
            id: randomUUID(),
            content: [{ type: 'text', text: `<system-reminder>` + String.fromCharCode(10) + memoLine + String.fromCharCode(10) + `</system-reminder>` }],
            source: { kind: 'qqbot:people-memo', form: 'instructions', ns },
          });
          this.logger?.info?.(`[小传] 注入 ${memoLine.length} 字 (session=${recMemo?.sessionKey ?? '?'})`);
        }
        // ★ CodeRabbit：**智能模式指令独立成块**（`qqbot:ctx-smart`）。
        //   原来它拼在群守则 body 里、共用 `rulesFp` 判重 ⇒ 群守则没变时（智能模式刚打开、
        //   或重启后恢复的会话）`skipGroupRules` 会把整条 body 丢掉 ⇒ 话题判断/压缩要求永远缺失。
        // ★★ 2026-11-27（主人指出）：**「无上下文模式·智能判断」也是 QQ 会话专用的** ——
        //   它讲的是"群聊消息量大、历史会随每轮送出、白烧钱"，判据也是"聊了 5 轮以上/对方换话题"
        //   这种群聊场景。非 QQ 会话（在 DSH 宿主界面里对话）没有这个问题，
        //   注进只会平白多一段 system-reminder。
        if (isQqBoundSession && ctxSmartOn && ctxSmartText) {
          const SMART_KIND = 'qqbot:ctx-smart';
          const smartFp = CTX_SMART_REMINDER.slice(0, 40);
          // ★ CodeRabbit：判重要看**剔旧之后**的 `_baseMsgs` —— `_stripOldCtxSmart` 已经把本批里的旧智能块删掉了，
          //   若还拿原始 `dec.messages` 判，就会误以为"本批已有"而不再补注，最终消息里反而没有这条提示。
          const _smartInBatch = (_baseMsgs as unknown[]).some((m) => {
            const mm = m as { source?: { kind?: string }; content?: Array<{ text?: string }> } | undefined;
            return mm?.source?.kind === SMART_KIND && String(mm.content?.[0]?.text ?? '').includes(smartFp);
          });
          let _smartInSurface = false;
          if (!_smartInBatch && agent?.session?.surface?.nodes && agent.session.eventAt) {
            for (const seq of agent.session.surface.nodes) {
              const ev = agent.session.eventAt(seq) as
                | { type?: string; data?: { source?: { kind?: string }; content?: unknown } }
                | undefined;
              if (ev?.type !== 'user/message' || ev.data?.source?.kind !== SMART_KIND) continue;
              const c = ev.data?.content as unknown;
              const txt = typeof c === 'string'
                ? c
                : Array.isArray(c)
                  ? c.map((b) => String((b as { text?: unknown } | undefined)?.text ?? '')).join(String.fromCharCode(10))
                  : '';
              if (txt.includes(smartFp)) {
                _smartInSurface = true;
                break;
              }
            }
          }
          if (!_smartInBatch && !_smartInSurface) {
            extraAll.push({
              role: 'user',
              id: randomUUID(),
              content: [{ type: 'text', text: `<system-reminder>` + String.fromCharCode(10) + CTX_SMART_REMINDER + String.fromCharCode(10) + `</system-reminder>` }],
              source: { kind: SMART_KIND, form: 'instructions', ns },
            });
          }
        }
        // ★ 2026-11-21（主人定）：**自己的备忘独立注入、独立判重**。
        //   原来和群守则共用一条 body（去重只比群守则指纹）⇒ 群守则不变时，备忘改了也**永远不会重注**，
        //   模型看到的始终是最老那份。现在按"上下文里最后一条备忘块是否已含当前备忘文本"判重：
        //   变了就补注一条（旧版留在历史里，新块写明"以此为准"）。
        if (isQqBoundSession && selfMemoText) {
          const MEMO_KIND = 'qqbot:self-memo';
          const _memoInBatch = (dec.messages as unknown[]).some((m) => {
            const mm = m as { source?: { kind?: string }; content?: Array<{ text?: string }> } | undefined;
            return mm?.source?.kind === MEMO_KIND && String(mm.content?.[0]?.text ?? '').includes(selfMemoText);
          });
          let _lastMemo = '';
          if (!_memoInBatch && agent?.session?.surface?.nodes && agent.session.eventAt) {
            for (const seq of agent.session.surface.nodes) {
              const ev = agent.session.eventAt(seq) as
                | { type?: string; data?: { source?: { kind?: string }; content?: unknown } }
                | undefined;
              if (ev?.type !== 'user/message' || ev.data?.source?.kind !== MEMO_KIND) continue;
              const c = ev.data?.content as unknown;
              _lastMemo = typeof c === 'string'
                ? c
                : Array.isArray(c)
                  ? c.map((b) => String((b as { text?: unknown } | undefined)?.text ?? '')).join(String.fromCharCode(10))
                  : '';
            }
          }
          if (!_memoInBatch && !_lastMemo.includes(selfMemoText)) {
            extraAll.push({
              role: 'user',
              id: randomUUID(),
              content: [{
                type: 'text',
                text: `<system-reminder>`
                  + String.fromCharCode(10)
                  + '〔你自己的备忘 · 最新版（之前若有旧版，一律以这条为准）〕'
                  + String.fromCharCode(10)
                  + selfMemoText
                  + String.fromCharCode(10)
                  + `</system-reminder>`,
              }],
              source: { kind: MEMO_KIND, form: 'instructions', ns },
            });
            this.logger?.info?.(`[备忘] 注入最新版 ${selfMemoText.length} 字`);
          }
        } else if (ctxSmartOn && selfMemoKey && selfMemoOk) {
          // ★ CodeRabbit：备忘被清空（用户用 context_memo 删光了）⇒ 历史里旧块还写着「以这条为准」，
          //   模型会继续把已删内容当备忘。这里补注一条「清空」状态；且只在**确实读到空**时补
          //   （未启用 / 读取失败时 selfMemoKey 为空，走不到这里，绝不覆盖有效备忘）。
          const MEMO_KIND = 'qqbot:self-memo';
          let _lastMemoEmpty = '';
          if (agent?.session?.surface?.nodes && agent.session.eventAt) {
            for (const seq of agent.session.surface.nodes) {
              const ev = agent.session.eventAt(seq) as
                | { type?: string; data?: { source?: { kind?: string }; content?: unknown } }
                | undefined;
              if (ev?.type !== 'user/message' || ev.data?.source?.kind !== MEMO_KIND) continue;
              const c = ev.data?.content as unknown;
              _lastMemoEmpty = typeof c === 'string'
                ? c
                : Array.isArray(c)
                  ? c.map((b) => String((b as { text?: unknown } | undefined)?.text ?? '')).join(String.fromCharCode(10))
                  : '';
            }
          }
          if (_lastMemoEmpty && !_lastMemoEmpty.includes('备忘已清空')) {
            extraAll.push({
              role: 'user',
              id: randomUUID(),
              content: [{
                type: 'text',
                text: `<system-reminder>` + String.fromCharCode(10)
                  + '〔你的备忘已清空：上下文里之前列出的备忘条目全部作废，不要再当作当前备忘使用。〕'
                  + String.fromCharCode(10) + `</system-reminder>`,
              }],
              source: { kind: MEMO_KIND, form: 'instructions', ns },
            });
            this.logger?.info?.('[备忘] 已清空 → 注入作废标记');
          }
        }
        // ★ 2026-11-20：**数学公式提示独立成块**（维护手册 §11.39 铁律：自己的 kind + 自己的判重）。
        //   不拼进群守则 body —— 那样开关切换时指纹判断容易漏，而且和群守则耦合。
        //   内容固定（182 字符），用"查有没有就不注"的去重（见下面的两步判断）。
        // ⚠️ 2026-11-20 主人实测：**每轮都在重复注入**。
        //   我一开始只查 dec.messages（本批），漏了 surface 历史 ⇒ 判断永远 false。
        //   **照抄群守则的两步去重**（L1932-1955 同款）：
        //     ① 本批 dec.messages 里有没有
        //     ② session surface 历史里有没有（agent.session.eventAt 遍历）
        const _hintInBatch = (dec.messages as unknown[]).some((m) =>
          (m as { source?: { kind?: string } } | undefined)?.source?.kind === 'qqbot:latex-hint');
        let _hintInSurface = false;
        if (!_hintInBatch && agent?.session?.surface?.nodes && agent.session.eventAt) {
          for (const seq of agent.session.surface.nodes) {
            const ev = agent.session.eventAt(seq) as
              | { type?: string; data?: { source?: { kind?: string } } }
              | undefined;
            if (ev?.type === 'user/message' && ev.data?.source?.kind === 'qqbot:latex-hint') {
              _hintInSurface = true;
              break;
            }
          }
        }
        // ⚠️ 2026-11-20 审查（第二轮）：**归属校验只能管这一段，不能提前 return 整个回调**。
        //   findByAgent 只查 this.sessions，而 resumeHostAgent 不写这个表 ——
        //   重启/回收后从 Web 打开的 QQ 会话在它眼里是 undefined。
        //   要是放在函数开头提前 return，小传注入 / peopleMemoInWeb / contextlessMode 全都不执行了。
        // ★ 2026-11-28（复审 Y5）：原来这里还要 `_ownedByMe = !!findByAgent(agent)`，
        //   而它对**本 PR 要修的那个场景（重启后从 web 打开的 QQ 会话）恒为 false** ⇒
        //   四道门里有一道永远不开，latex 提示照样注不进去。`isQqBoundSession` 已扛重启、
        //   是它的上位判据 ⇒ 直接去掉 `_ownedByMe`（否则只修好三样、第四样漏掉）。
        if (isQqBoundSession && this.config.latexHint === true && !_hintInBatch && !_hintInSurface) {
          extraAll.push({
            role: 'user',
            id: randomUUID(),
            content: [{ type: 'text', text: `<system-reminder>` + String.fromCharCode(10) + LATEX_HINT_BLOCK + String.fromCharCode(10) + `</system-reminder>` }],
            source: { kind: 'qqbot:latex-hint', form: 'instructions', ns },
          });
          this.logger?.debug?.('[latexHint] 注入数学公式提示');
        }
        // ★ 2026-11-21（issue #79）：**会话类型标注** —— 独立事件 + 自己的 source.kind。
        //   私聊与群聊的注入格式几乎同构，模型只能靠猜（实测把私聊判成群聊、按群规矩回复）。
        //   群名/昵称走官方 API（`session-kind.ts` 里带缓存 + 后台预取，注入本身同步不等网络）。
        //   ⚠️ source.kind 必须带 `qqbot:` 前缀（维护手册 §11.21：否则 dock 会把注入当成对方发言）。
        //
        //   ★★ 2026-11-21 主人实测「重启后没重新注入」：**不能依赖 `_ownedByMe`/`recMemo`** ——
        //      `findByAgent` 只查 this.sessions，重启/回收后从宿主恢复的 QQ 会话在它眼里是 undefined，
        //      于是这条注入会被整块跳过（group-rules 那套有同样隐患，但它另有 model-prefs 兜底）。
        //      这里改用 **sessionKey 反查**（model-prefs 的 sessionIds，纯内存），从 key 里解析 scope/peerId。
        const _kindKey = (() => {
          if (recMemo?.sessionKey) return String(recMemo.sessionKey);
          try {
            const sidNow = String((agent?.session as { id?: string } | undefined)?.id ?? '');
            return sidNow ? this.sessionKeyOfSession(sidNow) : '';
          } catch { return ''; }
        })();
        const _kindParts = (() => {
          const parsed = SessionManager.parseAnySessionKey(_kindKey);
          if (!parsed) return undefined;
          // 严格按本实例 platform + appId 校验归属，兼容 QQ 与全部官方 IM 平台（飞书/TG/Discord/Slack 等）
          if (parsed.platform !== this.platform) return undefined;
          const myAppId = String((this.config as { appId?: string }).appId ?? '');
          if (myAppId && parsed.appId !== myAppId) return undefined;
          // 仅 QQ 历史遗留会话键可能带 `@<uuid8>` 派生后缀；官方平台原始 chat_id 必须保持完整
          const peer = this.platform === 'qq'
            ? parsed.peerId.replace(/@[0-9a-f-]{8,}$/i, '')
            : parsed.peerId;
          return peer ? { scope: parsed.scope, peerId: peer } : undefined;
        })();
        if (this.config.sessionKindHint !== false && _kindParts) {
          const KIND = 'qqbot:session-kind';
          const myAppId = String((this.config as { appId?: string }).appId ?? '');
          const kindBotId = this.platform === 'qq' ? myAppId : `${this.platform}:${myAppId}`;
          const info = describeSessionKind(
            dataRootOf(this.config),
            kindBotId,
            _kindParts.scope,
            _kindParts.peerId,
            recMemo ? (recMemo as { peerName?: string }).peerName : undefined,
            {
              platform: this.platform,
              senderId: recMemo?.senderId,
            },
          );
          if (info.kind === 'group') {
            let effIsThread = recMemo?.isThread === true;
            let effParentPeerId = recMemo?.parentPeerId;
            if (!effIsThread || !effParentPeerId) {
              const persisted = this.lookupKnownThreadParent('group', _kindParts.peerId);
              if (persisted.isThread) {
                effIsThread = true;
                if (!effParentPeerId && persisted.parentPeerId) effParentPeerId = persisted.parentPeerId;
              }
            }
            if (effIsThread) {
              info.isThread = true;
              if (effParentPeerId) {
                info.parentPeerId = effParentPeerId;
                const pref = recMemo?.replyTarget?.platformRef as { parentChatName?: string } | undefined;
                const parentCached = describeSessionKind(
                  dataRootOf(this.config),
                  kindBotId,
                  'group',
                  effParentPeerId,
                  undefined,
                  { platform: this.platform },
                ).name;
                const pName = String(pref?.parentChatName || parentCached || '').trim();
                if (pName) info.parentName = pName;
              }
            }
          }
          // 仅自研 QQ 群聊同步附带缓存的 bot_state（官方 QQ 账号无自研 appSecret，跳过 mediaApi）
          if (this.platform === 'qq' && (this.config as { transport?: string }).transport !== 'official-im' && info.kind === 'group') {
            const stateApi = this.mediaApi ?? this.groupAdmin;
            const cachedState = stateApi?.peekBotState?.(_kindParts.peerId);
            if (cachedState) {
              info.botState = cachedState;
            } else if (stateApi && typeof stateApi.getBotState === 'function') {
              void stateApi.getBotState(_kindParts.peerId).catch(() => undefined);
            }
          }
          const _kindInBatch = (dec.messages as unknown[]).some((m) =>
            (m as { source?: { kind?: string } } | undefined)?.source?.kind === KIND);
          // ★ 名字与群内状态（bot_state）可能是异步预取或角色变更后才更新的。
          //   判重只看最新一条会话类型提示：只要当前生成的 desiredHint 文本与最新一条一致就不重复注，
          //   名字或群角色/权限发生变化时才补注一条（既保 Prefix Cache，又能让 AI 及时感知最新状态）。
          let _lastHintText = '';
          if (agent?.session?.surface?.nodes && agent.session.eventAt) {
            for (const seq of agent.session.surface.nodes) {
              const ev = agent.session.eventAt(seq) as
                | { type?: string; data?: { source?: { kind?: string }; content?: unknown } }
                | undefined;
              if (ev?.type !== 'user/message' || ev.data?.source?.kind !== KIND) continue;
              const c = ev.data?.content as unknown;
              _lastHintText = typeof c === 'string'
                ? c
                : Array.isArray(c)
                  ? c.map((b) => String((b as { text?: unknown } | undefined)?.text ?? '')).join(String.fromCharCode(10))
                  : '';
            }
          }
          const desiredHint = buildSessionKindHint(info);
          // 防缓存过期回退抖动：
          //  ① 若上一条已包含群内状态且名字未变，仅因 5 分钟 TTL 过期暂时没拿到 botState 时不降级重注；
          //  ② 若上一条已包含真实群名（群名「…），仅因 30 分钟群名缓存过期暂时 info.name='' 时不降级重注「群名未取到」。
          const stateLineNow = info.botState ? desiredHint.split('\n').find((l) => l.startsWith('[群内状态]')) ?? '' : '';
          const onlyStateCacheExpired = _lastHintText !== ''
            && info.kind === 'group'
            && !info.botState
            && _lastHintText.includes('[群内状态]')
            && (!info.name || _lastHintText.includes(`群名「${info.name}」`));
          const onlyNameCacheExpired = _lastHintText !== ''
            && !info.name
            && (
              (info.kind === 'group' && _lastHintText.includes('群名「') && (!stateLineNow || _lastHintText.includes(stateLineNow)))
              || (info.kind === 'c2c' && _lastHintText.includes('对方「') && (!info.senderId || info.senderId === info.peerId || _lastHintText.includes(`对方 ID=${info.senderId}`)))
            );
          const need = !onlyStateCacheExpired && !onlyNameCacheExpired && (_lastHintText === '' || !_lastHintText.includes(desiredHint));
          if (!_kindInBatch && need) {
            extraAll.push({
              role: 'user',
              id: randomUUID(),
              content: [{ type: 'text', text: `<system-reminder>` + String.fromCharCode(10) + desiredHint + String.fromCharCode(10) + `</system-reminder>` }],
              source: { kind: KIND, form: 'instructions', ns },
            });
            this.logger?.info?.(`[会话类型] 注入 kind=${info.kind}${info.name ? ` name=「${info.name}」` : ' name=(未取到)'}${info.botState?.member_role ? ` role=${info.botState.member_role}` : ''} key=${_kindKey}`);
          }
        }
        // ★★ 2026-11-27（主人在 `game` 工作区的会话里发现整段群守则被注入）：
        //   `body` 里那三样 ——
        //     · FIXED_CHANNEL_CONTEXT（@人语法 / 富媒体标记 / 引用写法）
        //     · refCtx（引用消息指令）
        //     · rules（群守则）
        //   **全是 QQ 会话专有的**。注进非 QQ 工作区的会话里，模型根本用不上，
        //   而且这一步要多烧约 1900 字（每个 step 都在）。
        //   ⚠️ 不能在这里提前 `return decision` —— 后面还有「会话类型」注入等步骤要走完，
        //   提前 return 会把它们一起吞掉。所以只把这一条 desired 从插入列表里去掉。
        //   （2026-11-28 更正：原注释说「ctxSmartText 在 web 会话里同样需要」—— 它现在也
        //     gate 成 QQ-only 了，那句理由已不成立；但那三样仍不能提前 return。）
        //   判据用 `isQqBoundSession`（已扛重启的版本）。
        const wantFixed = isQqBoundSession && !skipFixed && !!fixedDesired;
        const wantGroupRules = isQqBoundSession && !skipGroupRules && !!desired;
        const wantAppendPrompt = isQqBoundSession && !skipAppendPrompt && !!appendDesired;
        if (!wantGroupRules) {
          this.logger?.debug?.(`[inject-gate] 跳过群守则: qq=${isQqBoundSession} skip=${skipGroupRules} sid=${String((agent?.session as { id?: string } | undefined)?.id ?? '?').slice(0, 8)}`);
        }
        if (!wantFixed) {
          this.logger?.debug?.(`[inject-gate] 跳过渠道固定上下文: qq=${isQqBoundSession} skip=${skipFixed} sid=${String((agent?.session as { id?: string } | undefined)?.id ?? '?').slice(0, 8)}`);
        }
        if (!wantAppendPrompt) {
          this.logger?.debug?.(`[inject-gate] 跳过追加守则块: qq=${isQqBoundSession} skip=${skipAppendPrompt} sid=${String((agent?.session as { id?: string } | undefined)?.id ?? '?').slice(0, 8)}`);
        }
        const entered = [..._baseMsgs.slice(0, _at2), ...(wantFixed ? [fixedDesired] : []), ...(wantGroupRules ? [desired] : []), ...(wantAppendPrompt ? [appendDesired] : []), ...extraAll, ..._baseMsgs.slice(_at2)];
        return { ...dec, messages: entered };
      } catch {
        return decision;
      }
    });
  }

  /**
   * 主人 openid 白名单（config.groupAdmin.owners）。
   * 用于 QQ 审批卡片"谁可以点"的名单：发起者 + 这些主人。
   * @returns 非空字符串数组（配置缺失/异常时返回空数组）
   */
  adminOwners(): string[] {
    try {
      const list = (this.config as { groupAdmin?: { owners?: unknown } } | undefined)?.groupAdmin?.owners;
      return Array.isArray(list) ? list.map((x) => String(x)).filter((x) => x.length > 0) : [];
    } catch { return []; }
  }

  /** 共享 sessionId 时择优：优先正在运行回合的记录（防非回合预热中途劫持输出），同状态再取 lastActivity 最新 */
  private static isBetterSessionMatch(cand: SessionRecord, best: SessionRecord | undefined): boolean {
    if (!best) return true;
    const candBusy = (cand as { turnDispatched?: boolean; turnActive?: boolean }).turnDispatched === true
      || (cand as { turnActive?: boolean }).turnActive === true;
    const bestBusy = (best as { turnDispatched?: boolean; turnActive?: boolean }).turnDispatched === true
      || (best as { turnActive?: boolean }).turnActive === true;
    if (candBusy !== bestBusy) return candBusy;
    return (cand.lastActivity ?? 0) >= (best.lastActivity ?? 0);
  }

  findBySessionId(sessionId: string): SessionRecord | undefined {
    // 若多条 record 共享同一个 sessionId（如换 appId 迁移/预热残留），优先返回活跃回合或最近活跃的一条，避免回复路由到旧群
    let best: SessionRecord | undefined;
    for (const record of this.sessions.values()) {
      if (record.sessionId !== sessionId) continue;
      if (SessionManager.isBetterSessionMatch(record, best)) {
        best = record;
      }
    }
    return best;
  }

  /** 查宿主全局 agent registry(进程内存活 agent, 含 web/hub 等非 QQ 会话): 跨会话唤醒兜底 */
  findHostAgent(sessionId: string): { agent: DshAgent } | undefined {
    try {
      const agent = this.agents.get(sessionId);
      return agent ? { agent } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 宿主持久化恢复会话(重启后唤起): 进程内无活 agent 时, 用宿主 registry.resume 把
   * 持久化会话拉回内存(与 getOrCreate 的 resume 路径同源)。web/hub 会话也能这样唤起。
   * @returns agent 或 undefined(会话不存在/恢复失败)
   */
  async resumeHostAgent(sessionId: string): Promise<{ agent: DshAgent } | undefined> {
    try {
      const agent = this.agents.get(sessionId);
      if (agent) return { agent };
      // ★ 复审修（CodeRabbit Outside-diff）：宿主恢复路径也必须按建档快照续挂 slim
      //   （否则重启后经 session_wake / group-hub 先拉起来的会话会丢精简 ⇒ 反向打穿缓存）。
      //   只对**有快照**的会话传 setup；老会话保持原样（不传 setup）。
      let setup: ((agentCtx: Context) => Promise<void>) | undefined;
      try {
        // ★ 复审修（CodeRabbit）：按「分实例文件 vs 老共享文件」分层校验归属 ——
        //   ① 能反查到本实例 key ⇒ 允许回退老共享单文件（按映射的 key 取预设）
        //   ② 反查不到（可能是被 /new 替换掉的历史随机会话，或跨实例 hubSessionId）
        //      ⇒ 只查**本实例分文件**（它天然只存本实例建的会话）；命中后用快照里存的 sessionKey 还原预设
        const mappedKey = this.sessionKeyOfSession(sessionId);
        const binding = this.slimBindingOf(sessionId, !!mappedKey);
        if (binding) {
          // 三条路径：
          //   ① 活跃会话（mappedKey）→ 现行映射的预设（与普通 resume 一致）
          //   ② 被 /new 替换的本实例历史随机会话（有 presetId）→ 严格用建档时记录的 presetId（'' = 默认预设）
          //   ③ 旧快照没有 presetId 且已非当前映射 → 保守跳过 setup（绝不拿可变的 sessionKey 重新解析预设）
          let presetToUse: string | undefined;
          let canResolve = false;
          if (mappedKey) { presetToUse = this.effectivePreset(mappedKey); canResolve = true; }
          else if (binding.presetId !== undefined) { presetToUse = binding.presetId || undefined; canResolve = true; }
          if (canResolve) {
            const composed = await this.composePreset(presetToUse);
            if (composed.setup) setup = this.gateSetup(composed.setup, binding);
          }
        }
      } catch { /* slim 绑定失败不连累恢复 */ }
      const handle = await this.agents.resume({
        resumeSessionId: sessionId,
        ...(setup ? { setup } : {}),
      }).catch(() => undefined);
      if (!handle) return undefined;
      this.logger.info(`resumeHostAgent: session=${sessionId.slice(0, 8)}… ok`);
      return { agent: handle.agent };
    } catch (err) {
      this.logger.warn?.(`resumeHostAgent: ${sessionId.slice(0, 8)}… ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** 列出本 bot 全部活跃会话(通用插件能力: 供 session_list/跨会话唤醒等按 id 寻址) */
  listSessions(): Array<Pick<SessionRecord, 'sessionId' | 'scope' | 'peerId' | 'senderId' | 'lastActivity' | 'agentPreset'>> {
    const out: Array<Pick<SessionRecord, 'sessionId' | 'scope' | 'peerId' | 'senderId' | 'lastActivity' | 'agentPreset'>> = [];
    for (const record of this.sessions.values()) {
      out.push({
        sessionId: record.sessionId,
        scope: record.scope,
        peerId: record.peerId,
        senderId: record.senderId,
        lastActivity: record.lastActivity,
        agentPreset: record.agentPreset,
      });
    }
    return out;
  }

  /** 按 scope+peerId 解析 sessionId(与 getOrCreate 完全一致: 存在则用记录值, 否则确定性派生) */
  sessionIdFor(scope: ChatScope, peerId: string): string {
    const key = this.sessionKey(scope, peerId);
    const rec = this.sessions.get(key);
    if (rec) return rec.sessionId;
    return SessionId(this.currentSessionId(key));
  }

  findByAgent(agent: DshAgent): SessionRecord | undefined {
    if (diagEnabled()) {
      try {
        const _aid = String((agent as unknown as { id?: unknown })?.id ?? '-');
        const _sid = String((agent as unknown as { session?: { id?: unknown } })?.session?.id ?? '-');
        const _recs = [...this.sessions.values()].map((r) => String(r.sessionKey) + '|sid=' + String(r.sessionId) + '|aid=' + String((r.agent as unknown as { id?: unknown })?.id ?? '-') + '|rsid=' + String((r.agent as unknown as { session?: { id?: unknown } })?.session?.id ?? '-'));
        const _hit = [...this.sessions.values()].filter((r) => r.agent === agent).length;
        traceContextless('[fba-diag] aid=' + _aid + ' sid=' + _sid + ' 记录数=' + this.sessions.size + ' 引用命中=' + _hit + ' 记录明细=' + _recs.join(' ; '));
      } catch (e) { /* ignore */ }
    }
    let bestRef: SessionRecord | undefined;
    for (const record of this.sessions.values()) {
      if (record.agent === agent) {
        if (SessionManager.isBetterSessionMatch(record, bestRef)) bestRef = record;
      }
    }
    if (bestRef) return bestRef;
    // 兜底: 宿主可能给工具传入同会话的另一个 agent 实例(热更新/多实例后引用不一致), 但 id 稳定
    const aid = (agent as { id?: unknown } | undefined)?.id;
    if (aid !== undefined) {
      let bestId: SessionRecord | undefined;
      for (const record of this.sessions.values()) {
        if (record.agent.id === aid) {
          if (SessionManager.isBetterSessionMatch(record, bestId)) bestId = record;
        }
      }
      if (bestId) return bestId;
    }
    // ★ 2026-10-01 第三层兜底：按 session.id 匹配。
    //   实测（3099 隔离环境）工具执行时拿到的 agent，引用与 id 都与记录里的对不上
    //   （宿主可能传的是"同会话的另一个 agent 实例"），但 session.id 是稳定的。
    const sid = String((agent as { session?: { id?: unknown } } | undefined)?.session?.id ?? '');
    if (sid) {
      let bestSid: SessionRecord | undefined;
      for (const record of this.sessions.values()) {
        const matchDirect = String(record.sessionId) === sid;
        const rsid = matchDirect ? '' : String((record.agent as unknown as { session?: { id?: unknown } })?.session?.id ?? '');
        if (matchDirect || (rsid && rsid === sid)) {
          if (SessionManager.isBetterSessionMatch(record, bestSid)) bestSid = record;
        }
      }
      if (bestSid) return bestSid;
    }
    return undefined;
  }

  /** 按会话键找活跃会话(group/c2c); 无则 undefined(会话被回收/未建立) */
  findByPeer(scope: ChatScope, peerId: string): SessionRecord | undefined {
    return this.sessions.get(this.sessionKey(scope, peerId));
  }

  /**
   * 定时/主动注入: 向某会话塞一条新消息(像收到新消息, AI 带上下文处理并回复到 QQ)。
   * 会话当前不在(被回收/未建立)→ 返回 false, 由调用方决定(计数/跳过)。
   */
  async injectToPeer(scope: ChatScope, peerId: string, text: string, sourceKind?: string): Promise<boolean> {
    const key = this.sessionKey(scope, peerId);
    const record = this.sessions.get(key);
    if (!record) return false;
    try {
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: (sourceKind && sourceKind !== 'user' ? { kind: sourceKind } : { kind: 'user' }) as never,
      });
      // ★ 2026-12-06（CodeRabbit 第八/九轮 Major）：定时/跨会话注入不赋予主人身份，
      //   按宿主真实发车标记 `turnDispatched` 判忙，投递后同步置 `turnDispatched=true`。
      const hostBusy = record.turnDispatched === true;
      if (!hostBusy) {
        record.turnSenderId = undefined;
        record.panelTurnAuthorized = false;
        this.clearWebDirectTurn(record.sessionId);
      }
      record.agent.followup(message);
      markTurnDispatched(record, Date.now(), { refresh: !hostBusy });
      record.lastActivity = Date.now();
      // ★★ 2026-11-05（主人要求：扩展契约也要能打 QQ 标记）：
      //   `injectToPeer` **不走 handleInbound**，所以原来不会置 `turnOrigin` ⇒ 被当成
      //   "web 回合"，`webTurnSilent` 一开就把它的回复也静默掉了。
      //   而本方法的**全部调用方**都是 QQ 侧语义（定时任务 ticker、botplay 按钮回调、
      //   session_wake、命令注入、扩展 `caps.wakeTo`）—— 它们代表"QQ 那边有人在等"，
      //   所以这里统一标记成 QQ 回合（扩展想要"只进上下文不唤醒"请用 appendSilent / silentInto）。
      record.turnOrigin = 'qq';
      record.interjectLifted = false;
      record.turnStartAt = Date.now();
      this.logger.info(`injectToPeer: ${key} ok`);
      return true;
    } catch (err) {
      this.logger.warn?.(`injectToPeer failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** 返回本实例配置的主人 openid 白名单（实时读当前 config，已去重清洗） */
  getOwners(): string[] {
    return normalizeOwnerList(this.config.groupAdmin?.owners);
  }

  /**
   * 即时插话注入（2026-12-18）：向某会话注入一条合成消息并**在当前回合下一步立即生效**。
   *   · 优先走宿主 `agent.steer(msg)`（`send(msg, 'next-step', wakeup: true)`：回合进行中在下一步读到；
   *     若回合已空闲则立即唤醒新回合）；
   *   · 宿主无 `steer` 且当前回合进行中 → 走 `agent.inject(msg)` 插进下一步；
   *   · 其余（空闲且无 `steer`）→ 退回 `agent.followup(msg)`（与 `injectToPeer` 一致）。
   *   · 默认不赋予主人身份（fail-closed）；传 `{ asOwner: true, ownerOpenid? }` 且命中本实例主人白名单时，
   *     才将当前回合 `turnSenderId` 绑定为对应主人 openid（不改动 `panelTurnAuthorized`）。
   */
  async interjectToPeer(
    scope: ChatScope,
    peerId: string,
    text: string,
    sourceKind?: string,
    opts?: InterjectOptions,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const key = this.sessionKey(scope, peerId);
    const record = this.sessions.get(key);
    if (!record) return false;
    const t = String(text ?? '').trim();
    if (!t) return false;
    const ownerRes = resolveInterjectOwner(this.getOwners(), opts);
    if (!ownerRes.ok) {
      this.logger.warn?.(`interjectToPeer rejected: ${ownerRes.reason}`);
      return false;
    }
    try {
      const message = createUserMessage({
        content: [{ type: 'text', text: t }],
        source: (sourceKind && sourceKind !== 'user' ? { kind: sourceKind } : { kind: 'user' }) as never,
      });
      const r = executeInterjectOnRecord({
        agent: record.agent as never,
        record: record as never,
        message,
        ownerId: ownerRes.ownerId,
        clearWebDirectTurn: (sid) => this.clearWebDirectTurn(sid),
        liftWebTurnSilent: true,
      });
      if (!r.ok) {
        this.logger.warn?.(`interjectToPeer failed (${key}): ${r.reason}`);
        return false;
      }
      this.logger.info(`interjectToPeer(${r.mode}): ${key} busy=${r.hostBusy} asOwner=${!!ownerRes.ownerId} ok`);
      return true;
    } catch (err) {
      this.logger.warn?.(`interjectToPeer failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** 读取当前会话键的换档/重置代次（O(1) 同步无锁，供 inbound/debounce 乐观校验） */
  getLifecycleGen(scope: ChatScope, peerId: string): number {
    return this.lifecycleGate.getResetGen(this.sessionKey(scope, peerId));
  }

  /** 判断某个 sessionId 是否已被换档/重置退役 */
  isSessionRetired(sessionId: string | undefined): boolean {
    return this.lifecycleGate.isRetired(sessionId);
  }

  /** 乐观校验：确认自 expectedGen 以来未发生换档/重置且 sessionId 未退役 */
  isSessionCurrent(scope: ChatScope, peerId: string, expectedGen: number, sessionId?: string): boolean {
    return this.lifecycleGate.isCurrent(this.sessionKey(scope, peerId), expectedGen, sessionId);
  }

  /** 获取本实例对应的两阶段持久化投递日志（按账号 dataRoot 隔离；无 dataRoot 时走实例级纯内存日志） */
  getDeliveryJournal(): DeliveryJournal {
    const dr = String(this.resolveDataRootSmart() ?? '').trim();
    if (dr) return getDeliveryJournal(dr, this.logger);
    if (!this.memoryDeliveryJournal) {
      this.memoryDeliveryJournal = new DeliveryJournal({ filePath: '', logger: this.logger });
    }
    return this.memoryDeliveryJournal;
  }

  /**
   * Phase 2 投递落盘确认：调用 DSH 0.4 `ctx.get('sessions').flush(session)` 确认事件刷盘后标记 `delivered`。
   * 仅当宿主不具备 Cordis `.get()` 容器（轻量单测桩）且缺失 `sessions.flush` 时直接完成结算；
   * 真实宿主下 `flush` 未就绪/失败/超时则保持 `pending`，留待崩溃恢复期校验 `sessionPersistence` 或自然过期。
   */
  async confirmDelivery(record: SessionRecord, deliveryId: string): Promise<boolean> {
    const id = String(deliveryId ?? '').trim();
    if (!id) return false;
    const targetSession = record.agent.session;
    const targetSid = record.sessionId;
    const journal = this.getDeliveryJournal();
    const res = await flushSessionDurably(this.ctx, targetSession);
    const realHost = hasCordisServiceLookup(this.ctx);
    if (res.ok || (res.reason === 'unsupported' && !realHost)) {
      journal.markDelivered(id, res.reason);
      return true;
    }
    this.logger.warn?.(
      `[delivery-journal] sessions.flush 未确认落盘(暂保留 pending): deliveryId=${id} sid=${targetSid} reason=${res.reason}${res.error ? ` err=${res.error}` : ''}`,
    );
    return false;
  }

  /**
   * 启动恢复：扫描归属本实例的未决投递日志，在严格防诈尸 TTL（默认 2 分钟）、访问策略校验、
   * 跨账号归属隔离与宿主持久化查重下，对未进入 `agent/inbox/spliced` 的有效条目执行确定性重放。
   */
  async recoverPendingDeliveries(opts?: {
    maxAgeMs?: number;
    maxTotal?: number;
    maxPerChat?: number;
    force?: boolean;
    isAllowed?: (entry: DeliveryJournalEntry) => boolean;
  }): Promise<RecoverySummary> {
    const summary: RecoverySummary = { scanned: 0, replayed: 0, deduped: 0, expired: 0, dropped: 0, failed: 0 };
    if (this.disposed) return summary;
    if (this.pendingDeliveryRecoveryRan && opts?.force !== true) return summary;

    const journal = this.getDeliveryJournal();
    if (!journal.ensureLoaded()) {
      summary.failed += 1;
      return summary;
    }
    this.pendingDeliveryRecoveryRan = true;

    const maxAgeMs = Math.max(1_000, opts?.maxAgeMs ?? journal.recoveryMaxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS);
    const maxTotal = Math.max(1, opts?.maxTotal ?? 20);
    const maxPerChat = Math.max(1, opts?.maxPerChat ?? 5);
    const realHost = hasCordisServiceLookup(this.ctx);

    // 跨账号归属守卫：共用 dataRoot 时绝不触碰、淘汰或重放其他账号的未决条目
    const ownsEntry = (e: DeliveryJournalEntry): boolean => this.sessionKey(e.scope, e.peerId) === e.sessionKey;

    const checkAccess = (entry: DeliveryJournalEntry): boolean => {
      if (typeof opts?.isAllowed === 'function') {
        try { return Boolean(opts.isAllowed(entry)); } catch { return false; }
      }
      const acc = this.config.access;
      if (!acc) return true;
      if (entry.scope === 'c2c') {
        if (acc.c2cMode === 'disabled') return false;
        if (acc.c2cMode === 'allowlist') {
          const rawAllow = Array.isArray(acc.c2cAllow) ? acc.c2cAllow : [];
          const allow = rawAllow.map((x) => String(x ?? '').trim()).filter(Boolean);
          // 与自研 QQ 实时管线（middleware-setup.ts）一致：仅原始数组为空或显式包含 '*' 时全部放行，避免 [' '] 被误扩大
          if (rawAllow.length === 0 || allow.includes('*')) return true;
          return allow.includes(entry.peerId) || (Boolean(entry.senderId) && allow.includes(String(entry.senderId)));
        }
        return true;
      }
      if (acc.groupMode === 'disabled') return false;
      if (acc.groupMode === 'allowlist') {
        const rawAllow = Array.isArray(acc.groupAllow) ? acc.groupAllow : [];
        const allow = rawAllow.map((x) => String(x ?? '').trim()).filter(Boolean);
        if (rawAllow.length === 0 || allow.includes('*')) return true;
        const pref = entry.replyTarget?.platformRef as { parentPeerId?: unknown } | undefined;
        const parentPeerId = (typeof pref?.parentPeerId === 'string' && pref.parentPeerId.trim()
          ? pref.parentPeerId.trim()
          : this.lookupKnownThreadParent('group', entry.peerId).parentPeerId) || '';
        return allow.includes(entry.peerId) || (Boolean(parentPeerId) && allow.includes(parentPeerId));
      }
      return true;
    };

    summary.expired += journal.pruneExpiredPending(maxAgeMs, ownsEntry);
    const candidates = journal.listPending().filter(ownsEntry);
    summary.scanned = candidates.length + summary.expired;
    if (candidates.length === 0) {
      if (summary.expired > 0) {
        journal.compact();
        this.logger.info?.(`[delivery-journal] 启动恢复：已清理 ${summary.expired} 条过期未决投递（>${Math.round(maxAgeMs / 1000)}s）`);
      }
      return summary;
    }

    const perChatReplayed = new Map<string, number>();

    for (const entry of candidates) {
      if (this.disposed) break;
      if (!ownsEntry(entry)) continue;

      if ((this.config as { outboundMode?: string }).outboundMode === 'nothink') {
        journal.markDropped(entry.deliveryId, 'outbound-nothink');
        summary.dropped += 1;
        continue;
      }

      if (journal.nowMs() - entry.createdAt > maxAgeMs) {
        journal.markDropped(entry.deliveryId, 'expired-ttl');
        summary.expired += 1;
        continue;
      }

      if (!entry.text.trim()) {
        journal.markDropped(entry.deliveryId, 'empty-text');
        summary.dropped += 1;
        continue;
      }

      if (!checkAccess(entry)) {
        journal.markDropped(entry.deliveryId, 'access-revoked');
        summary.dropped += 1;
        continue;
      }

      if (this.isSessionRetired(entry.sessionId)) {
        journal.markDropped(entry.deliveryId, 'session-retired');
        summary.dropped += 1;
        continue;
      }

      const curSid = String(this.currentSessionId(entry.sessionKey) ?? '');
      if (curSid && curSid !== entry.sessionId) {
        journal.markDropped(entry.deliveryId, 'session-superseded');
        summary.dropped += 1;
        continue;
      }

      // 与实时入站共享进程内投递占位，避免启动恢复与平台重推并发双发
      if (!journal.claimActive(entry.deliveryId)) {
        summary.deduped += 1;
        continue;
      }

      try {
        // 先查宿主持久化日志：若崩溃前已落入 agent/inbox/spliced，则直接标记 delivered，绝不重复发送
        const preCheck = await isMessageInsertedInSessionLog(this.ctx, entry.sessionId, entry.messageId);
        if (preCheck.status === 'inserted') {
          journal.markDelivered(entry.deliveryId, 'already-in-session-log');
          summary.deduped += 1;
          continue;
        }
        if (preCheck.status === 'error' || (preCheck.status === 'unsupported' && realHost)) {
          // fail-closed：读取会话日志失败或真实宿主 sessionPersistence 尚未就绪时保留 pending，绝不盲目重放
          this.logger.warn?.(
            `[delivery-journal] 跳过重放(sessionPersistence 不可用): deliveryId=${entry.deliveryId} sid=${entry.sessionId} status=${preCheck.status}${preCheck.error ? ` err=${preCheck.error}` : ''}`,
          );
          summary.failed += 1;
          continue;
        }

        const chatCount = perChatReplayed.get(entry.sessionKey) ?? 0;
        if (summary.replayed >= maxTotal || chatCount >= maxPerChat) {
          journal.markDropped(entry.deliveryId, 'replay-cap-exceeded');
          summary.dropped += 1;
          continue;
        }

        // 若当前会话已在线活跃，先直接复用而不经 getOrCreate 提前覆写实时出站 replyTarget
        const existingRec = this.sessions.get(entry.sessionKey);
        const existingLive = existingRec && (!existingRec.adopted || this.agents.get(existingRec.sessionId) === existingRec.agent)
          ? existingRec
          : undefined;
        const record = existingLive
          ?? await this.getOrCreate(entry.scope, entry.peerId, entry.senderId ?? '', entry.replyTarget);

        if (this.disposed) break;
        if (journal.nowMs() - entry.createdAt > maxAgeMs) {
          journal.markDropped(entry.deliveryId, 'expired-ttl');
          summary.expired += 1;
          continue;
        }
        if (record.sessionId !== entry.sessionId || this.isSessionRetired(entry.sessionId)) {
          journal.markDropped(entry.deliveryId, 'session-mismatch-after-resume');
          summary.dropped += 1;
          continue;
        }

        // 先 flush 再复核持久化日志，消除活跃 Agent 内存缓冲未刷盘的去重盲区
        const preFlush = await flushSessionDurably(this.ctx, record.agent.session);
        if (preFlush.ok) {
          const postCheck = await isMessageInsertedInSessionLog(this.ctx, entry.sessionId, entry.messageId);
          if (postCheck.status === 'inserted') {
            journal.markDelivered(entry.deliveryId, 'already-in-session-log');
            summary.deduped += 1;
            continue;
          }
          if (postCheck.status === 'error' || (postCheck.status === 'unsupported' && realHost)) {
            this.logger.warn?.(
              `[delivery-journal] 复核会话日志不可用(放弃本次重放): deliveryId=${entry.deliveryId} status=${postCheck.status}${postCheck.error ? ` err=${postCheck.error}` : ''}`,
            );
            summary.failed += 1;
            continue;
          }
        } else if (preFlush.reason !== 'unsupported' || realHost) {
          // 明确 flush 失败/超时/无持久化监听器时 fail-closed，避免在活跃会话已收件但未落盘窗口重复派发
          this.logger.warn?.(
            `[delivery-journal] 恢复前 sessions.flush 未通过(fail-closed 保留 pending): deliveryId=${entry.deliveryId} reason=${preFlush.reason}${preFlush.error ? ` err=${preFlush.error}` : ''}`,
          );
          summary.failed += 1;
          continue;
        }

        // 最终同步提交守卫（最后一个 await 之后、调用 agent 之前，中间零 await）
        if (this.disposed) break;
        if (
          this.sessions.get(entry.sessionKey) !== record
          || record.sessionId !== entry.sessionId
          || this.isSessionRetired(entry.sessionId)
        ) {
          journal.markDropped(entry.deliveryId, 'session-changed-during-recovery');
          summary.dropped += 1;
          continue;
        }
        if ((this.config as { outboundMode?: string }).outboundMode === 'nothink') {
          journal.markDropped(entry.deliveryId, 'outbound-nothink');
          summary.dropped += 1;
          continue;
        }
        if (!checkAccess(entry)) {
          journal.markDropped(entry.deliveryId, 'access-revoked');
          summary.dropped += 1;
          continue;
        }
        if (journal.nowMs() - entry.createdAt > maxAgeMs) {
          journal.markDropped(entry.deliveryId, 'expired-ttl');
          summary.expired += 1;
          continue;
        }
        if (journal.isDelivered(entry.deliveryId)) {
          summary.deduped += 1;
          continue;
        }

        const baseMsg = createUserMessage({
          content: [{ type: 'text', text: entry.text }],
          source: (entry.sourceKind && entry.sourceKind !== 'user' ? { kind: entry.sourceKind } : { kind: 'user' }) as never,
        });
        const msg = withDeterministicMessageId(baseMsg as unknown as Record<string, unknown>, entry.messageId);

        const hostBusy = record.turnDispatched === true;
        if (!hostBusy) {
          this.clearWebDirectTurn(record.sessionId);
          record.turnSenderId = entry.isHumanInbound === true && entry.senderId ? entry.senderId : undefined;
          record.panelTurnAuthorized = false;
          record.turnOrigin = 'qq';
          record.interjectLifted = false;
          record.turnStartAt = Date.now();
        }
        record.lastActivity = Date.now();

        const steerFn = (record.agent as unknown as { steer?: (m: unknown) => void }).steer;
        if (entry.mode === 'inject' && hostBusy && typeof record.agent.inject === 'function') {
          record.agent.inject(msg);
        } else if ((entry.mode === 'steer' || entry.mode === 'inject') && typeof steerFn === 'function') {
          steerFn.call(record.agent, msg);
        } else {
          record.agent.followup(msg);
        }

        markTurnDispatched(record, Date.now(), { refresh: !hostBusy });
        await this.confirmDelivery(record, entry.deliveryId);
        summary.replayed += 1;
        perChatReplayed.set(entry.sessionKey, chatCount + 1);
      } catch (err) {
        this.logger.warn?.(
          `[delivery-journal] 启动恢复重放失败: deliveryId=${entry.deliveryId} key=${entry.sessionKey} err=${err instanceof Error ? err.message : String(err)}`,
        );
        summary.failed += 1;
      } finally {
        journal.releaseActive(entry.deliveryId);
      }
    }

    journal.compact();
    this.logger.info?.(
      `[delivery-journal] 启动恢复完成: scanned=${summary.scanned} replayed=${summary.replayed} deduped=${summary.deduped} expired=${summary.expired} dropped=${summary.dropped} failed=${summary.failed}`,
    );
    return summary;
  }

  async remove(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.sessionKey(scope, peerId);
    const prevSid = String(this.sessions.get(key)?.sessionId ?? this.currentSessionId(key) ?? '');
    // 同步推进 sessionEpoch 与 lifecycleGate：确保在途 getOrCreate 恢复旧档时命中过期守卫，绝不覆盖新随机 ID
    this.bumpEpoch(key);
    this.lifecycleGate.bumpResetGen(key, prevSid || undefined);
    if (prevSid) {
      try { this.getDeliveryJournal().dropBySession(prevSid, 'session-retired'); } catch { /* ignore */ }
    }
    // 重置时必须持久化一个全新的随机 sessionId：若仅 clearSessionId，下次入站会按默认公式
    // 重新派生出刚被退役的 prevSid，导致后续消息全部被 isSessionRetired 永久拒收！
    const nextFreshSid = SessionId(randomUUID());
    try { this.modelResolver.setSessionId(key, nextFreshSid); } catch { /* ignore */ }
    // 无论当前内存是否已有活跃会话，重置命令都应清理本会话的静默暂存与未派发防抖窗
    try { notifyPeerReset(this.resolveDataRootSmart(), `${scope}:${peerId}`, this.resetAccountScope()); } catch { /* ignore */ }
    try { clearPendingMemo(key); } catch { /* ignore */ }
    const record = this.sessions.get(key);
    if (!record) return;
    this.sessions.delete(key);
    try {
      const drRm = this.resolveDataRootSmart();
      if (drRm && record.sessionId) clearSessionCompactArtifacts(drRm, key, String(record.sessionId));
    } catch { /* ignore */ }
    if (!record.adopted) {
      record.agent.cancel({ kind: 'user' });
      await record.handle.dispose().catch(() => {});
    }
    this.logger.info(`session removed: key=${key} next=${nextFreshSid}${record.adopted ? ' (adopted detached)' : ''}`);
  }

  async disposeAll(): Promise<void> {
    // ★★ 4.2（第三版修正）：**先置拆卸标志**（在途流程据此提前退出，不再重挂）
    this.disposed = true;
    // ★★ 4.2：逆序摘掉根作用域监听器（放在最前面 —— 先切断事件源再拆会话）
    for (let i = this.hostListenerDisposers.length - 1; i >= 0; i -= 1) {
      const off = this.hostListenerDisposers[i];
      if (typeof off !== 'function') continue;
      try { off(); } catch { /* 单个失败不影响其余 */ }
    }
    this.hostListenerDisposers.length = 0;
    this.webDirectTurnSessions.clear();
    this.seenWebDirectMsgKeys.clear();
    this.busySendModeOverrides.clear();
    this.lifecycleGate.clear();
    // ⚠️ **不要**复位 __rulesMounted —— 见 `disposed` 注释：复位会让在途入站重挂已拆实例的监听器。
    this.evictor.dispose();
    const records = [...this.sessions.values()];
    this.sessions.clear();
    const owned = records.filter((r) => !r.adopted);
    for (const record of owned) {
      record.agent.cancel({ kind: 'user' });
    }
    const retryTasks: Promise<unknown>[] = [];
    for (const sid of [...this.pendingDisposeHandles.keys()]) {
      retryTasks.push(...this.retryPendingDisposes(sid, 'disposeAll'));
    }
    this.inflightCreates.clear();
    await Promise.allSettled([...owned.map((r) => r.handle.dispose()), ...retryTasks]);
    this.logger.info(`all sessions disposed (count=${records.length}, owned=${owned.length}, adopted=${records.length - owned.length})`);
  }

  get size(): number {
    return this.sessions.size;
  }
}

/** 从消息对象中提取纯文本（用于导出/统计） */
function extractMessageText(
  message: SessionEventLike['message'],
): string {
  const blocks = message?.content;
  if (!blocks || !Array.isArray(blocks)) return '';

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}