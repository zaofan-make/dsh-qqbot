import { type InterjectOptions } from './interject-owner.js';
import { WEB_DIRECT_ACTOR } from './web-direct.js';
import { SessionLifecycleGate } from './lifecycle-gate.js';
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
import type { Context } from '@deepseek-ai/cordis';
import type { ChatScope, Logger, ReplyTarget } from '../types.js';
import type { ImQQBotConfig } from '../config.js';
import type { ModelRoute, ModelEntry } from '../model/types.js';
import type { DshAgent, DshAgentRegistry, ModelSwitchMode, ModelSwitchModeUsed, SessionRecord, SessionStatus, TokenUsageStats } from './types.js';
import type { QQBotSender } from '../transport/outbound-buffer.js';
import { createGroupAdmin } from '../api/group-admin.js';
/**
 * DSH 0.3 `data.fork(childId, { at })` 的安全分叉边界计算（对齐 dsh-api-session-controller）：
 * 取最后一个已完成的 `turn/end`，向后吞掉不启动新回合的尾随元数据事件，
 * 遇到新 `turn/start` / `user/message(surfaceOp='append')` / `agent/inbox/spliced` 即停。
 * 无已完成回合时返回 undefined。
 */
export declare function latestCompletedPrefixBoundary(events: readonly {
    seq?: number;
    type?: string;
    surfaceOp?: string;
}[] | undefined): number | undefined;
export declare class SessionManager {
    private readonly ctx;
    private readonly agents;
    private readonly config;
    private readonly logger;
    private sessions;
    /** 每会话 key 的换代单调代次（用于识别 await dispose/create 期间是否已被并发重建或替换） */
    /** 会话生命周期门闩（短临界区锁 + 单调 resetGen + 已退役 sessionId 集合，防换档并发串场与重入死锁） */
    readonly lifecycleGate: SessionLifecycleGate;
    private readonly sessionEpoch;
    /** 每会话 key 的原地路由写入代次（用于给原地切换与在途分叉建立共同提交顺序，防止迟到分叉覆盖后来的原地切换） */
    private readonly routeEpoch;
    private bumpEpoch;
    private bumpRouteEpoch;
    private readonly evictor;
    private readonly modelResolver;
    /** QQ 通道发送能力(由 bootstrap 注入)；仅作为 qqChannel service 暴露给通道工具，不在此注册工具 */
    private channelSender;
    /** 群守则热更新: 每次 system prompt 渲染现读 settings.yaml(SettingsReader fresh 模式) */
    private liveSettingsReader;
    /** 需求 A · POC：工具 Schema 精简包装的 disposer（按 agentCtx 存；WeakMap ⇒ 多实例隔离 + 不泄漏） */
    private readonly slimDisposers;
    /**
     * 需求 A · POC：本次 setup **允许挂**工具精简的 agentCtx（放行标记）。
     *
     * 判据在 getOrCreate：create = 开关开着；resume = 该 sessionId 有持久化建档记录。
     * ⚠️ 不能用「内存里见过没有」判断新旧 —— 空闲回收 / 重启后 agentCtx 是新对象，
     *   内存集合分不清「已按精简跑过的会话」vs「从未精简的老会话」，
     *   会把新会话 resume 后丢回原版 read ⇒ 反向再打穿一次 KV 前缀缓存（反重力 Major 1）。
     */
    private readonly slimPlans;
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
    get sender(): QQBotSender | undefined;
    installChannelSender(sender: QQBotSender): void;
    /**
     * 最近一次"建会话"失败的原始错误（2026-10-24 加，issue #18）。
     * 起因：create 抛的错只在 logger 里留一行，命令层统一回「请稍后再试」，
     * 手机上完全没法自助排查（cwd 相对路径就是这么被藏住的）。
     */
    lastCreateError: string;
    /** 本实例工作目录(多账号独立; 缺省进程 cwd) */
    get cwd(): string;
    /** 插件数据根(表情包/.qqbot/扩展统一挂其下; config.dataRoot 缺省=cwd) */
    get dataRoot(): string;
    /** 本实例图库目录(多账号: 每实例数据根独立; config.sticker.dataDir 可覆盖) */
    get stickerDataDir(): string;
    /** 本实例定时任务目录(多账号: 每实例数据根独立) */
    get scheduleDataDir(): string;
    /** 本实例通道平台（缺省 'qq'；官方 IM 桥接实例为 'lark' 等） */
    get platform(): string;
    /** 本实例群管理客户端(懒建; 仅 QQ 通道且 groupAdmin.enabled=true 时可用) */
    get groupAdmin(): ReturnType<typeof createGroupAdmin> | undefined;
    private _groupAdmin?;
    /**
     * 素材上传专用的轻量客户端（2026-10-30）：
     *   md-media 只借它的 apiCall 走 `/v2/media-images` 传图，与「群管理功能开不开」无关。
     *   以前直接复用 groupAdmin，而 groupAdmin.enabled=false 时那个 getter 恒返回 undefined，
     *   于是本地图 markdown 永远不改写，正文把 `![说明](D:\...\x.jpg)` 原样当文本发给群友。
     */
    get mediaApi(): ReturnType<typeof createGroupAdmin> | undefined;
    private _mediaApi?;
    /** 对话内默认管理群(web/非群会话时群工具用它; 空=未配置) */
    get manageGroup(): string;
    /** 当前出站模式(adaptive/passive/silent/nothink; 命令与 channel 工具读它显示当前值) */
    get outboundMode(): string;
    /** 实例 settingsNs(多账号实例 id; 无则默认 im-qqbot) */
    get settingsNs(): string;
    constructor(ctx: Context, agents: DshAgentRegistry, config: ImQQBotConfig, logger: Logger);
    /**
     * 动态获取 sessions 服务（fork 能力，可选）
     */
    private getSessionsService;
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
    listModelEfforts(provider: string, model: string): Promise<string[]>;
    /**
     * 全局兜底档位（旧接口，仍是卡片以外几处的默认值）。
     *
     * ⚠️ 别拿它去给"某个模型"列选项 —— 它不知道模型是谁。要列某模型的档位用 `listModelEfforts`。
     */
    listReasoningEfforts(): Promise<string[]>;
    getEffectiveModel(scope: ChatScope, peerId: string): ModelRoute | undefined;
    /** 当前实例是否开启「开新会话时归档旧会话」（默认开） */
    isArchiveOnNewSessionEnabled(): boolean;
    /** 读取当前活跃会话 ID（无活跃会话返回 undefined） */
    getActiveSessionId(scope: ChatScope, peerId: string): string | undefined;
    /**
     * 预判切到目标模型时是否会触发「换会话（fork/新开）」分支（给 `/model` 弹切换方式确认卡片用）：
     * - 无活跃会话 → 不会换会话（直接存偏好）；
     * - 同服务商且同模型（仅改思考强度或无变化）→ 不会换会话（直接原地更新）；
     * - 活跃会话且服务商或模型发生变化 → 会触发换会话分支，且标注是否跨服务商与当前会话 ID。
     */
    willSwitchModelChangeSession(scope: ChatScope, peerId: string, target: {
        provider: string;
        model: string;
    }): {
        willChange: boolean;
        crossProvider: boolean;
        current?: ModelRoute;
        sessionId?: string;
    };
    /**
     * 切换模型（默认 fork 新开子会话保留上下文；支持显式 mode='in-place' 原地切换或 'fresh' 全新空会话）。
     * ⚠️ 2026-09-11 主人定: 模型偏好改为绑定会话(sessionId)——override 存到 fork 后的
     *    新会话 id, 使新会话/新档不再继承 peer 级旧偏好(修复"新建会话默认火山")。
     */
    setModelOverride(scope: ChatScope, peerId: string, inputRoute: ModelRoute, opts?: {
        mode?: ModelSwitchMode;
        confirmIfActive?: boolean;
        expectedSessionId?: string;
        /** 可选请求归属守卫：在异步 sanitizeRouteAsync 结束后复检，返回 false 即视为已被更新请求取代 */
        isStillValid?: () => boolean;
    }): Promise<ModelRoute & {
        superseded?: boolean;
        sessionChanged?: boolean;
        modeUsed?: ModelSwitchModeUsed;
        sessionId?: string;
        archiveRequested?: boolean;
        noCompletedTurnFallback?: boolean;
        current?: ModelRoute;
        crossProvider?: boolean;
    }>;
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
    startNewSession(scope: ChatScope, peerId: string, inherit?: boolean, presetId?: string, fallback?: {
        replyTarget?: ReplyTarget;
        senderId?: string;
    }): Promise<'forked' | 'rotated' | 'superseded' | 'failed'>;
    /** 当前会话生效 preset: 会话覆盖(/new 指定) > config.preset */
    private effectivePreset;
    /** 当前会话实际生效的人格(展示用): 会话记录 agentPreset(已挂载) > effectivePreset */
    getEffectivePreset(scope: ChatScope, peerId: string): string | undefined;
    /**
     * 热切换预设(2026-09-10 主人确认: 设置页就是这么热切的):
     * 直接调宿主 agentPresets.recompose(agent.ctx, id) —— 重绑 agent 的 scope 父级
     * 到目标 preset 的 standing mount, 立即生效、不丢会话历史、不 fork。
     * 这是宿主「账号和预设」设置页同款通道(实测语气即变)。
     * @returns 'ok' | 'no-session' | 'no-preset' | 'recompose-failed'
     */
    switchPreset(scope: ChatScope, peerId: string, presetId: string): Promise<string>;
    /**
     * 需求 A 正式版：给 setup 包一层「本会话要挂的工具精简配置」（plan）。
     *   · create：resolveSlimPlan(key)（单会话选择 > 全局 config.toolSlim）
     *   · resume：slimBindingOf(sessionId)（建档快照；没有 ⇒ undefined ⇒ 不动老会话）
     */
    private gateSetup;
    /** 实例标识（appId || ns）—— 与 settings-host / sessionPromptFileOf 同口径（复审 Major 2） */
    private slimInstId;
    /** 全局 toolSlim 配置（QQ 机器人设置页）；env DSH_QQBOT_TOOL_SLIM=1 兜底开 */
    private globalSlimConfig;
    /** 单会话选择（dock 单会话设置）。无记录 / 读失败 ⇒ undefined = 跟随全局 */
    private slimChoiceOf;
    /** 新会话生效配置：单会话选择 > 全局；enabled=false ⇒ undefined（不挂） */
    private resolveSlimPlan;
    /**
     * resume 的建档快照（没有 ⇒ undefined ⇒ 老会话不动；有 ⇒ 按当年快照续挂，不改缓存）。
     * allowLegacy=false 时**不查老共享单文件**（复审修：跨实例 hubSessionId 不能拿别实例的绑定）。
     */
    private slimBindingOf;
    /** 新建会话且要挂精简 ⇒ 落盘记一笔（空闲回收 / 重启后 resume 据此续挂） */
    private lockSlimSession;
    /**
     * 复审修（CodeRabbit）：快照落盘失败 ⇒ 立刻把这会话的 slim 撤掉（slimPlans 删 + 拆 already-挂的 L1/L2/L3）。
     * 在发出第一条 LLM 请求之前就退回原版工具表 ⇒ 既零缓存打穿，又保证「磁盘没锁上 = 不算启用」。
     */
    private rollbackSlim;
    /** 刷新工具精简（先拆旧的 → 再按本 session 的 plan 重挂；无 plan ⇒ 只拆不挂） */
    private refreshToolSlim;
    /** 列出宿主可用 agent presets(供 /presets 命令; 失败返回空) */
    listPresets(): Promise<Array<{
        id: string;
        name?: string;
        broken?: boolean;
    }>>;
    /** 校验 preset id 是否存在(供 /new <id>; 未知/损坏返回 false) */
    hasPreset(id: string): Promise<boolean>;
    private permissionPresetsService;
    /** 列出宿主权限档(如 workspace-write / danger-full-access / read-only) */
    listPermissionPresets(): Promise<Array<{
        value: string;
        name: string;
        description?: string;
    }>>;
    /** 当前会话权限档名 */
    currentPermissionPreset(scope: ChatScope, peerId: string): string;
    /** 切权限档: 校验名字 → svc.set(session, name) */
    switchPermissionPreset(scope: ChatScope, peerId: string, name: string): Promise<{
        ok: boolean;
        msg: string;
    }>;
    /** fork 当前会话 → 新 childId; inherit=true 用旧历史做 seed(切模型), false 全新空档; 失败降级 dispose */
    private forkCurrentSession;
    clearModelOverride(scope: ChatScope, peerId: string): void;
    listAvailableModels(): Promise<ModelEntry[]>;
    listProviders(): string[];
    getSessionRecord(scope: ChatScope, peerId: string): SessionRecord | undefined;
    getStatus(scope: ChatScope, peerId: string): SessionStatus;
    getTokenUsage(scope: ChatScope, peerId: string): TokenUsageStats;
    exportMarkdown(scope: ChatScope, peerId: string): string;
    private countMessages;
    private sessionKey;
    /** 对外暴露与存储口径完全一致的会话键（供 /status 回显与跨平台工具复用） */
    sessionKeyForPeer(scope: ChatScope, peerId: string): string;
    /** 判断某 DSH sessionId 是否归属本实例（同时覆盖内存活跃表与持久化 PrefsStore，防空闲回收/重启后漏判） */
    hasKnownSessionId(sid: string): boolean;
    /** 解析 QQ (`qqbot:<appId>:<scope>:<peerId>`) 或官方 IM (`im:<platform>:<appId>:<scope>:<peerId>`) 会话键 */
    private static parseAnySessionKey;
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
    private sessionKeyOfSession;
    /**
     * 这个会话是不是**别的实例**的通道会话（反查到了 key，但 platform/appId 不属于本实例）。
     *
     * ⚠️ 必须和「反查不到」区分开（CodeRabbit 2026-11-28 · Major）：
     *   - **反查不到** → 未绑定的纯 web 会话，走**全局** contextless 设置（原行为，保留）；
     *   - **别的实例的** → **一律不处理**，否则会拿本实例的全局窗口去裁剪别人的历史（不可逆）。
     *   两者合并成同一个空串就会出这个事故。
     */
    private isForeignSession;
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
    private extTagFor;
    private deriveSessionId;
    private currentSessionId;
    private composePreset;
    /** 获取或恢复或创建会话（get → resume → create） */
    getOrCreate(scope: ChatScope, peerId: string, senderId: string, replyTarget: ReplyTarget, opts?: {
        forceNew?: boolean;
    }): Promise<SessionRecord>;
    /** `qq_panel_manage` 滑动空闲过期时间：5 分钟无调用即永久失效，需主人再次通过 Dock 或 /panel 触发注册 */
    static readonly PANEL_TOOL_IDLE_TTL_MS: number;
    /** 按会话记录的面板工具滑动租约（带单调代次 gen 与在途计数 inFlight，防并发回滚误删与跨代误续期） */
    private readonly panelToolLeases;
    private panelLeaseSeq;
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
    private readonly webDirectTurnSessions;
    /** 标记某会话当前回合为主人在 DSH 宿主界面直接发送（由 pre-step 调用；不要求配置主人白名单） */
    markWebDirectTurn(sessionId: string, turn?: number): void;
    /** 清除 DSH 宿主界面直发回合标记 */
    clearWebDirectTurn(sessionId: string | undefined): void;
    /** 查询某会话当前回合是否为主人在 DSH 宿主界面直接发送（过期惰性清理，fail-closed） */
    isWebDirectTurn(sessionId: string | undefined): boolean;
    /**
     * 已见过的界面直发消息键（消息 id 或 rpcId），用于区分「新消息」与「重放消息」。
     * ★ 2026-12-18（CodeRabbit）：不能用正文是否带 DIRECT_MARK 前缀判断授权 —— 主人粘贴以该前缀开头的新消息会被误判为重放；
     *   前缀只用于避免重复显示标记。容量有上限，超出按插入顺序淘汰最旧的。
     */
    private readonly seenWebDirectMsgKeys;
    private static readonly SEEN_WEB_DIRECT_CAP;
    /** 记一条界面直发消息键；返回 true = 第一次见（新消息） */
    private noteWebDirectMsgKey;
    private readonly busySendModeOverrides;
    private busyKey;
    /**
     * 设置 / 清除单会话的繁忙消息策略覆盖。
     * @param mode `'queue'` 专注（新消息等本回合结束再处理）/ `'interject'` 边聊边干（插进当前回合下一步）/ `null` 清除覆盖
     * @param opts.ttlMs 多少毫秒后自动失效（≥ 1 秒）
     * @param opts.untilTurnEnd 本回合 turn/end 时自动失效
     * @returns 参数合法并已生效时返回 true
     */
    setBusySendModeOverride(scope: string, peerId: string, mode: BusySendMode | null, opts?: {
        ttlMs?: number;
        untilTurnEnd?: boolean;
        by?: string;
    }): boolean;
    /** 读取单会话覆盖（过期惰性清理）；没有覆盖返回 undefined */
    getBusySendModeOverride(scope: string, peerId: string): BusySendModeOverride | undefined;
    /** 生效中的繁忙消息策略：单会话覆盖 > 设置页 `behavior.debounce.busySendMode` > 默认 queue */
    effectiveBusySendMode(scope: string, peerId: string): {
        mode: BusySendMode;
        source: 'override' | 'config';
        override?: BusySendModeOverride;
    };
    /** turn/end：撤销该会话上 `untilTurnEnd` 的覆盖（内存无记录时按本实例持久映射反查 peer，并校验仍为当前绑定会话） */
    private clearTurnScopedBusyOverride;
    /** 获取当前有效租约代次（>0 表示未过期；过期且无在途调用时自动清理并返回 0） */
    getPanelToolLeaseGen(scope: 'group' | 'c2c', peerId: string): number;
    /** 查询该会话是否仍处于有效的 5 分钟面板工具租约内（过期自动清理并返回 false；用于拒绝新工具调用） */
    hasPanelToolForPeer(scope: 'group' | 'c2c', peerId: string): boolean;
    /** 查询该会话是否仍持有未过期或在途（inFlight > 0）的面板租约（供插话隔离与权限校验共用，跨到期点不提前解除隔离） */
    hasActiveOrInFlightPanelLease(scope: 'group' | 'c2c', peerId: string): boolean;
    /** 进入一次 `qq_panel_manage` 调用：校验未过期后返回其租约代次并递增在途计数 */
    enterPanelToolCall(scope: 'group' | 'c2c', peerId: string): number;
    /** 离开一次 `qq_panel_manage` 调用：释放指定代次的在途计数，且仅当仍为同一代次租约时续期 5 分钟 */
    leavePanelToolCall(scope: 'group' | 'c2c', peerId: string, expectedGen: number, shouldExtend: boolean, ttlMs?: number): void;
    /** 每次 `qq_panel_manage` 调用完成后重置 5 分钟滑动计时器（兼容旧调用方） */
    touchPanelToolLease(scope: 'group' | 'c2c', peerId: string, ttlMs?: number): void;
    /** 回滚刚登记但唤醒失败的面板工具租约（传入 expectedGen 时仅撤回同代次租约，绝不误删并发新请求刷新的租约） */
    revokePanelToolForPeer(scope: 'group' | 'c2c', peerId: string, expectedGen?: number): void;
    /**
     * 实时校验当前回合是否有权执行 `qq_panel_manage` 的远端读写操作（fail-closed）：
     *  0. 首先校验 5 分钟滑动租约仍在有效期内或在途（`hasActiveOrInFlightPanelLease`）；
     *  1. 若绑定了 `boundSessionId`，必须与当前活跃会话 `rec.sessionId` 一致（防止被替换的旧档重新领取后借新会话授权）；
     *  2. 仅认回合启动时绑定的 `record.panelTurnAuthorized === true`（彻底杜绝普通群友回合中途被混合批次插话升级为面板特权回合）；
     *  3. 其余（空 actor、定时任务、后台唤醒、普通群成员、回合已结束）→ 一律拒绝。
     */
    isPanelManageAuthorized(scope: 'group' | 'c2c', peerId: string, boundSessionId?: string): boolean;
    /** 按会话启用一次 `qq_panel_manage` 工具并开启新一轮 5 分钟滑动租约（仅当会话已在内存并挂载成功时返回 true；否则登记待建会话时挂载并返回 false） */
    enablePanelToolForPeer(scope: 'group' | 'c2c', peerId: string, ttlMs?: number): boolean;
    private attachPanelToolIfEnabled;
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
    private readonly lastHostModel;
    adoptHostModel(scope: ChatScope, peerId: string, agent: unknown): boolean;
    /**
     * 把内部模型路由转成宿主认识的 agentOptions。
     *
     * 宿主的 agentOptions 只有 provider/model/reasoningEffort 三个字段（见 dsh-api-session-controller 的
     * agentOptions()）。原来这里把内部路由 `{ provider, model, effort }` 直接当 agentOptions 传，
     * effort 被宿主丢掉 ⇒ 宿主按"没开思考"建会话，第一轮 body 就是 thinking:{type:'disabled'}。
     * 本地 27B 在无思考档位时会把 reply_gate 当成"开口开关"连传 reply:false，整轮被 hook 取消，
     * 用户看到的是满屏 tool call aborted 且一个字不回（2026-11-27 实测）。缺档时补默认档。
     */
    private toAgentOptions;
    private applyModelRoute;
    /**
     * 通道工具自愈 + 固化(2026-09-05 升级): 每次消息都全量幂等注册 channel-tools(静态 import,
     * 进程加载的就是最新 dist) → 重启后"恢复"会话的第一条消息也会自动把 reply_gate 等正式工具
     * 全部注册上,**工具永久固化, 重启不再需要 /tools-reload**(热刷只留给进程内"新增"工具的即时生效)。
     * 已注册工具重复注册会被 channel-tools 内部静默跳过(already registered), 无副作用无噪音。
     */
    ensureChannelTools(record: SessionRecord): Promise<void>;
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
    ensureChannelContext(record: SessionRecord): Promise<void>;
    hotReloadChannelTools(agentCtx: Context): Promise<void>;
    /** 对所有活会话的 agentCtx 执行一次工具热刷新。返回给人看的摘要文本。 */
    reloadAllChannelTools(): Promise<string>;
    /** 数据根（pre-step 与 inbox/claimed 共用一份算法 —— 差一级就会一处写、一处读）。 */
    private resolveDataRootSmart;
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
    private syncScopedToolsOnClaim;
    /** cwd 分流(通用, 不写死实例名): 只对本实例配置的 cwd 匹配的 agent 注入本实例群守则。
     *  每个实例在 patch 里配自己的 cwd + settingsNs, 即自动分流;
     *  其他实例/项目(web、别的 cwd)的 agent 一律不注入, 避免群守则污染非本 bot 会话。 */
    private nsForCwd;
    /** 群守则热更新: 现读 settings.yaml 对应 ns 的 groupPrompt; 读失败仅回退本实例 ns 的内存 config。 */
    private readLiveGroupPromptForNs;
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
    private readonly hostListenerDisposers;
    /**
     * ★★ 4.2（第三版修正）：**已拆卸**。
     *
     * 为什么必须有：`disposeAll()` 之后，**在途的入站流程**可能还在 `await ensureChannelTools(...)`，
     * 恢复后会继续执行 `ensureGroupRules(record)` —— 若只靠"复位 __rulesMounted"来允许重挂，
     * 旧 manager 会**重新挂上 3 个根监听器**，而网关的幂等 dispose 不会再来清它们。
     * 热重建后旧实例因此继续参与工具注册和 pre-step 处理（僵尸）。
     * 现在改成：拆卸后**永不允许**再挂，在途流程看到 disposed 直接退出。
     */
    private disposed;
    ensureGroupRules(_record: SessionRecord): Promise<void>;
    /**
     * 主人 openid 白名单（config.groupAdmin.owners）。
     * 用于 QQ 审批卡片"谁可以点"的名单：发起者 + 这些主人。
     * @returns 非空字符串数组（配置缺失/异常时返回空数组）
     */
    adminOwners(): string[];
    findBySessionId(sessionId: string): SessionRecord | undefined;
    /** 查宿主全局 agent registry(进程内存活 agent, 含 web/hub 等非 QQ 会话): 跨会话唤醒兜底 */
    findHostAgent(sessionId: string): {
        agent: DshAgent;
    } | undefined;
    /**
     * 宿主持久化恢复会话(重启后唤起): 进程内无活 agent 时, 用宿主 registry.resume 把
     * 持久化会话拉回内存(与 getOrCreate 的 resume 路径同源)。web/hub 会话也能这样唤起。
     * @returns agent 或 undefined(会话不存在/恢复失败)
     */
    resumeHostAgent(sessionId: string): Promise<{
        agent: DshAgent;
    } | undefined>;
    /** 列出本 bot 全部活跃会话(通用插件能力: 供 session_list/跨会话唤醒等按 id 寻址) */
    listSessions(): Array<Pick<SessionRecord, 'sessionId' | 'scope' | 'peerId' | 'senderId' | 'lastActivity' | 'agentPreset'>>;
    /** 按 scope+peerId 解析 sessionId(与 getOrCreate 完全一致: 存在则用记录值, 否则确定性派生) */
    sessionIdFor(scope: ChatScope, peerId: string): string;
    findByAgent(agent: DshAgent): SessionRecord | undefined;
    /** 按会话键找活跃会话(group/c2c); 无则 undefined(会话被回收/未建立) */
    findByPeer(scope: ChatScope, peerId: string): SessionRecord | undefined;
    /**
     * 定时/主动注入: 向某会话塞一条新消息(像收到新消息, AI 带上下文处理并回复到 QQ)。
     * 会话当前不在(被回收/未建立)→ 返回 false, 由调用方决定(计数/跳过)。
     */
    injectToPeer(scope: ChatScope, peerId: string, text: string, sourceKind?: string): Promise<boolean>;
    /** 返回本实例配置的主人 openid 白名单（实时读当前 config，已去重清洗） */
    getOwners(): string[];
    /**
     * 即时插话注入（2026-12-18）：向某会话注入一条合成消息并**在当前回合下一步立即生效**。
     *   · 优先走宿主 `agent.steer(msg)`（`send(msg, 'next-step', wakeup: true)`：回合进行中在下一步读到；
     *     若回合已空闲则立即唤醒新回合）；
     *   · 宿主无 `steer` 且当前回合进行中 → 走 `agent.inject(msg)` 插进下一步；
     *   · 其余（空闲且无 `steer`）→ 退回 `agent.followup(msg)`（与 `injectToPeer` 一致）。
     *   · 默认不赋予主人身份（fail-closed）；传 `{ asOwner: true, ownerOpenid? }` 且命中本实例主人白名单时，
     *     才将当前回合 `turnSenderId` 绑定为对应主人 openid（不改动 `panelTurnAuthorized`）。
     */
    interjectToPeer(scope: ChatScope, peerId: string, text: string, sourceKind?: string, opts?: InterjectOptions): Promise<boolean>;
    /** 读取当前会话键的换档/重置代次（O(1) 同步无锁，供 inbound/debounce 乐观校验） */
    getLifecycleGen(scope: ChatScope, peerId: string): number;
    /** 判断某个 sessionId 是否已被换档/重置退役 */
    isSessionRetired(sessionId: string | undefined): boolean;
    /** 乐观校验：确认自 expectedGen 以来未发生换档/重置且 sessionId 未退役 */
    isSessionCurrent(scope: ChatScope, peerId: string, expectedGen: number, sessionId?: string): boolean;
    remove(scope: ChatScope, peerId: string): Promise<void>;
    disposeAll(): Promise<void>;
    get size(): number;
}
//# sourceMappingURL=session-manager.d.ts.map