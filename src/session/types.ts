/**
 * 会话管理层类型定义
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ChatScope, ReplyTarget } from '../types.js';

/** AgentSetup hook 类型 */
export type AgentSetup = (agentCtx: Context) => Promise<void> | void;

/** dsh SessionEvent 简化类型（用于统计 token 用量 / 导出） */
export interface SessionEventLike {
  type: string;
  seq?: number;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  message?: {
    content?: Array<{ type: string; text?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** dsh Agent 简化接口 */
export interface DshAgent {
  readonly id: string;
  readonly ctx: Context;
  /** 底层 session（fork 时作为 source，events 用于统计/导出） */
  readonly session: {
    readonly id: string;
    readonly events?: readonly SessionEventLike[];
  };
  cancel(cause: { kind: string }): void;
  followup(message: unknown): void;
  /** 宿主实例能力(可选探测): 注入消息不唤醒 agent, 排队到下个 step 组包(事件通知用) */
  inject?(message: unknown): void;
  whenIdle(): Promise<void>;
}

export interface DshAgentHandle {
  agent: DshAgent;
  dispose(): Promise<void>;
}

/** sessions 服务（fork 能力） */
export interface SessionsService {
  fork(source: unknown, boundary?: number): { events: readonly unknown[] };
}

export interface DshAgentRegistry {
  /** 获取进程内已存活的 agent */
  get(sessionId: string): DshAgent | undefined;
  /** 从持久化存储恢复 session */
  resume(options: {
    resumeSessionId: string;
    agentOptions?: { provider?: string; model?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  /** 创建全新 session */
  create(options: {
    sessionId: string;
    meta?: { cwd?: string; parentSession?: string; seedLength?: number; agentPreset?: string };
    seed?: readonly unknown[];
    agentOptions?: { provider?: string; model?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  /** DSH 0.3 / 0.4：基于已获取的 SessionData（如 data.fork() 产物）创建 agent（0.3.0-rc.4+ 可省略 mode，但仍兼容 mode:'create'） */
  createFromData?(
    data: unknown,
    options?: {
      mode?: 'create' | 'restore';
      agentOptions?: { provider?: string; model?: string };
      setup?: AgentSetup;
    },
  ): Promise<DshAgentHandle>;
}

/** `/model` 切换模式：fork=新开子会话保留上下文（默认）| in-place=当前会话原地切换 | fresh=全新空会话 */
export type ModelSwitchMode = 'fork' | 'in-place' | 'fresh';

/** `setModelOverride` 实际采用的切换结果 */
export type ModelSwitchModeUsed =
  | 'unchanged'
  | 'effort-only'
  | 'in-place'
  | 'fork'
  | 'fresh'
  | 'deferred'
  | 'degraded'
  | 'confirm-needed';

/** `/preset` 切换/记录结果 */
export type PresetSwitchResult =
  | 'ok'
  | 'deferred'
  | 'recorded'
  | 'no-session'
  | 'no-preset'
  | 'locked'
  | 'stale'
  | 'recompose-failed';

/** agent-presets 服务接口（可选，部署中可能没有） */
export interface AgentPresetsLike {
  readonly defaultId: string;
  resolve(id?: string): Promise<{ id: string }>;
  mount(agentCtx: Context, id?: string): Promise<unknown>;
  /** DSH 0.4.1+ 新增：按会话锁定规则串行切换预设并返回解析后的 presetId */
  select?(agent: unknown, id: string): Promise<string | unknown>;
  /** DSH 0.4.0 及更早版本的旧接口（0.4.1 已移除，保留仅作向下兼容兜底） */
  recompose?(agentCtx: Context, id: string): Promise<unknown>;
}

/** preset 组合结果 */
export interface PresetComposition {
  agentPreset?: string;
  setup?: AgentSetup;
}

/** 单个会话记录 */
export interface SessionRecord {
  sessionKey: string;
  sessionId: string;
  agent: DshAgent;
  handle: DshAgentHandle;
  replyTarget: ReplyTarget;
  scope: ChatScope;
  peerId: string;
  senderId: string;
  /** true = 官方 IM 话题线程子会话（DSH 0.4 Thread-as-Chat，仅 isolated 模式） */
  isThread?: boolean;
  /** 话题所属父群裸 ID（用于群守则/表情禁群/上下文提示继承） */
  parentPeerId?: string;
  /** 话题所属父群完整 chatKey */
  parentChatKey?: string;
  /** 话题锚定根消息 key */
  rootMessageKey?: string;
  lastActivity: number;
  agentPreset?: string;
  /** 会话内最近一次真实入站(QQ 收到消息)时间戳; 定时注入/injectToPeer 不刷新 → 「适配主动」用它判最近 */
  lastInboundAt?: number;
  /**
   * **当前回合的权限归属者**（2026-12-06 · 主人定 + 审查闭环）。
   *
   * 语义：
   *   1. 绝不能用 `senderId`（建会话者，复用时永不更新）；
   *   2. 新开回合（`followup`）时绑定到发起人；
   *   3. 回合进行中**主人亲自插话进当前回合（`inject` / 防抖 `interjectBatch`）**时，允许升级为该主人
   *      （支持主人在场中途授意/切权限）；非主人插话与不进当前回合的静默旁观/低分拦截绝不改写；
   *   4. 后台/定时/扩展/提问卡片唤醒置 `undefined` 并置忙（fail-closed）；
   *   5. 回合结束（`clearTurnActive`）与换代/自愈（`resetTurnState`）一律清为 `undefined`
   *      （不维护与宿主平行的影子 FIFO 队列，避免任何溢出、漏登记或异步乱序错配提权）。
   */
  turnSenderId?: string;
  /**
   * 本回合是否为已验证的指令面板配置回合（仅由 Dock `askAiToConfigurePanels`、主人 `/panel` 文本或按钮命令
   * 在真正派发回合那一刻同步置 `true`；回合结束 `clearTurnActive`、取消、换代 `/new`/`fork`、
   * 后台定时 `injectToPeer`、或新开普通非面板回合时一律归零 `false`，严格单回合绑定，永不泄漏给后续回合）。
   */
  panelTurnAuthorized?: boolean;
  /** LLM 回合进行中标记: 入站预占位或出站事件期间=true, turn/end 复位 → debounce 见它忙就把新消息全攒着 */
  turnActive?: boolean;
  /** 单调递增回合代次（每次新开回合、turn/end 或完整换代复位递增；自愈保活时保持不变，用于防止跨回合异步回执污染） */
  turnSeq?: number;
  /** 本回合已向外部通道发出的机器人消息 ID 集合（含原始 key 与去前缀裸 ID），用于严格绑定表情中断手势 */
  currentTurnMessageIds?: Set<string>;
  /**
   * 宿主**已真正领到消息并启动/运行回合**（2026-12-06 · CodeRabbit 第九轮 Major）。
   *
   * 与 `turnActive` 的区别：`inbound.ts` 在 `await buildAggregateBlocks` / `await callWakeHooks`
   * 之前会预先置 `turnActive = true` 通知防抖层；期间宿主其实尚未收到 `followup`（可能仍空闲）。
   * 后台唤醒判断是否"已有宿主回合在跑"必须看 `turnDispatched`（仅在同步调用 `followup` 或收到
   * 宿主 `assistant/*`、`tool/*` 真实进展事件时置 `true`，`clearTurnActive` 置 `false`），
   * 避免后台唤醒在 `inbound.ts` 的 `await` 窗口抢跑时误以为已有主人回合而继承主人身份。
   */
  turnDispatched?: boolean;
  /**
   * 最近一次置 `turnActive = true` 的时刻（2026-12-06 加）。
   *
   * 用途：`turn/end` 一旦丢了（`/new` fork 换掉 sessionId 是最典型的），`turnActive` 会永远为真，
   * 该会话后面每条消息都被当成"插话"塞进队列，**只有重启才能恢复**。
   * 有了时间戳就能做超时自愈（见 `session/turn-activity.ts` 的 `isTurnStale` / `healStuckTurn`）。
   * 没有这个字段的老记录一律"不算卡死"—— 没有依据不乱清。
   */
  turnActiveAt?: number;
  /**
   * **宿主**最近一次真正有进展的时刻（2026-12-06 加，配合 `turnActiveAt` 做卡死判定）。
   *
   * 为什么不能只用 `turnActiveAt`：入站每来一条消息都会把它刷新一遍 —— 只要用户持续说话
   * （间隔小于阈值），卡死判定就**永远不会命中**，会话永远哑着。
   * 所以分开记：
   *   · `turnActiveAt`  = 「**开启**这个回合的时刻」（只有真正新开回合才写，插话不写）；
   *   · `turnProgressAt` = 「宿主有动静」（`assistant/*`、`tool/*` 事件才写）。
   * 卡死判定取两者的**较大值**：长工具期间有 `tool/call`→`tool/result` 撑着不会误判；
   * `turn/end` 丢了之后用户再怎么发消息也刷不新手戳，超时就能自愈。
   */
  turnProgressAt?: number;
  /**
   * 本回合已插话几次（2026-10-09 加，用于**逐次缩短**插话提示省 token）：
   * 0/undefined = 还没插过 → 用完整提示；≥1 → 用更短的提示（语义已在上下文里）。
   * 回合结束（turn/end）时由 outbound 清零。
   */
  interjectSeq?: number;
  /**
   * true = 借用宿主/Web 端已在线的 Agent（未由本插件新建句柄）。
   * 闲置回收与插件卸载时仅解绑本地记录，绝不 cancel/dispose 外部正在使用的会话；
   * 下次复用前会核对 `agents.get(sessionId) === record.agent`，防止向已被 Web 端关闭的僵尸 Agent 投递。
   */
  adopted?: boolean;
  /** setup 收到的 agent ctx(工具自愈用；setup 竞态失败时可能缺) */
  agentCtx?: unknown;
  /** 通道工具是否已确认装载(自愈幂等标记) */
  channelToolsReady?: boolean;
  /**
   * 本回合的**输入来源**（2026-11-05 加，配合设置项 `webTurnSilent`）。
   *
   * - `'qq'`：这一回合由 QQ 入站触发（含定时任务/面板任务那种伪造入站）→ 正常发 QQ
   * - `undefined`：没有 QQ 入站 → 视为 **web/外部界面发起的回合**
   *
   * 用途：勾了「web 回合静默」后，`undefined` 的回合**正文块不发 QQ**（见 outbound.send）。
   * 回合结束（turn/end）时清空。
   */
  turnOrigin?: 'qq' | 'external';
  /**
   * 本回合是否**因插话而解除静默**（2026-11-05 主人定：插话后**全部放行**，不是只放一块）。
   * `interjectBatch` 注入成功时置 true，turn/end 清零。
   */
  interjectLifted?: boolean;
  /**
   * 本回合开始的时刻（epoch ms；2026-11-05 加）。
   * 用途：配合 `lastInboundAt` 判断「**这个回合期间 QQ 侧有没有动静**」——
   * 兜底那些「扩展直接调宿主底层 API 注入、插件感知不到」的情况：
   * 只要本回合开始后群里有人说过话，`webTurnSilent` 就不静默。
   */
  turnStartAt?: number;
}

/** 会话状态信息（/status 用） */
export interface SessionStatus {
  active: boolean;
  sessionId?: string;
  provider?: string;
  model?: string;
  preset?: string;
  /** 已记录到本会话偏好、待下次开新会话（/new 或 /bot-new）生效的人格 */
  nextPreset?: string;
  lastActivity?: number;
  messageCount?: number;
}

/** token 用量统计（/cost 用） */
export interface TokenUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
