/**
 * dsh-im-qqbot 插件配置 Schema
 *
 * 配置入口: profile 的 cordis.patch.yml → im-qqbot config(改动热重载, 无需重启)。
 * Web 可视化设置: 注册 im-qqbot settings 命名空间(可编辑项 = EditableConfigSchema:
 * behavior / sticker.gates / injectRules), 用户层存 ~/.dsh/settings.yaml, live 生效。
 * ⚠️ 本地手改功能(配置化改造, 2026-09-03)。
 */
import Schema from '@deepseek-ai/schemastery';

export interface AccessControlConfig {
  /** C2C 访问模式 */
  c2cMode: 'open' | 'allowlist' | 'disabled';
  /** C2C 白名单（user openid） */
  c2cAllow: string[];
  /** 群聊访问模式 */
  groupMode: 'open' | 'allowlist' | 'disabled';
  /** 群聊白名单（group openid） */
  groupAllow: string[];
}

/** 延迟聚合(debounce)配置 — 独立于群冷却的另一套机制 */
export interface DebounceConfig {
  /** 总开关。true=消息先进"待派发窗口", 静默/攒够才一次派发; false=关(走原逻辑) */
  enabled: boolean;
  /** 最近说话者停止发言多少秒后触发一次派发(默认3)。0=不停顿(立即派发, 等效关掉静默等待) */
  silenceSec: number;
  /** 窗口内消息攒满多少条立即触发(默认10), 不等人停 */
  maxMsgs: number;
  /** @bot 消息是否也走延迟(默认true)。false=@到秒回(不聚合) */
  mentionDelayed: boolean;
  /**
   * 回合(LLM 正在思考/输出)中群友新消息怎么处理(2026-10-07 主人定):
   *   'queue'     = 排队(默认/现状): 攒在窗口里等这轮回合结束(turn/end)再整批送入;
   *   'interject' = 插话: 照样先聚合(静默/条数), 但不等回合结束 —— 聚合好就 inject 到
   *                 当前回合的**下一个轮次边界**(宿主 next-step 队列), AI 本轮就能读到。
   */
  busySendMode: 'queue' | 'interject';
}

/** 回复调度(冷却)配置 */
export interface BehaviorConfig {
  /** 群普通(未@)消息回复最小间隔(秒)。0=不限制; 默认60 */
  freeIntervalSec: number;
  /** 被@消息回复最小间隔(秒)。0=@总是立即回 */
  mentionIntervalSec: number;
  /** 私聊(C2C)回复最小间隔(秒)。0=不限制 */
  directIntervalSec: number;
  /** 延迟聚合(防连发只回第一句; 与上面三项冷却互不干扰) */
  debounce: DebounceConfig;
}

/** 表情包主动发送闸门(默认不限制; 总开关 enabled=false 一票关闭) */
export interface StickerGatesConfig {
  enabled: boolean;
  perTurnMax: number;
  perWindowSec: number;
  maxPerWindow: number;
  dailyBudgetPerGroup: number;
  dupTTLHours: number;
  activityWindowSec: number;
  activityMinMsgs: number;
  bannedGroups: string[];
  libRoots: string[];
}

/**
 * 工具 / dock 标签的可见性（2026-11-26，issue #94）。
 *
 * 两层结构：**类**给默认，**单项**给例外。
 *   · 用户在设置页取消「群治理」这个类 → 该类 10 个工具全隐藏
 *   · 再单独把 group_kick 勾回来 → overrides.group_kick = true
 *   · 判定：`overrides[name] ?? classes[类] ?? true`
 */
export interface VisibilityConfig {
  /** 内置工具（32 个）的可见性 */
  tools?: {
    /** 类开关（默认值）。键 = ToolScope */
    classes?: Partial<Record<ToolScope, boolean>>;
    /** 单项覆盖（例外）。键 = 工具名 */
    overrides?: Record<string, boolean>;
  };
  /** 悬浮球里的标签可见性（自定义扩展标签不受此控制） */
  dock?: {
    classes?: Partial<Record<DockTabCap, boolean>>;
    overrides?: Record<string, boolean>;
  };
}

/**
 * 工具的能力归属。
 *   · `group`  纯群治理：没有群就是空壳（10 个）
 *   · `cross`  跨会话投递：私聊用户也需要「主动找人说事」（5 个）
 *   · `memo`   人物记忆：私聊主力（1 个）
 *   · `base`   其余：媒体/表情/会话控制/定时（16 个）
 */
export type ToolScope = 'group' | 'cross' | 'memo' | 'base';

/** dock 标签的能力归属（自定义扩展标签不在其中，永远显示） */
export type DockTabCap = 'group' | 'cross' | 'base';

export interface StickerConfig {
  /** 是否自动收藏群图片（默认开，只存本地不外发） */
  collectEnabled: boolean;
  /** 图库数据根目录（默认 {agent cwd}/表情包） */
  dataDir: string;
  /** 主动发送闸门(默认不限制) */
  gates: StickerGatesConfig;
  /** 新图自动打标总开关 */
  autoTagEnabled: boolean;
  /** 视觉CLI命令模板(含{img}占位); 空=自动探测本机视觉CLI(modlens等); 探测不到则不自动打标 */
  visionCli: string;
  /**
   * 一条消息里的图**全部**下载入库（2026-11-26 主人要求）。
   *    true  = 全部入队，后台按并发上限慢慢消化，赶在消息组装前下完几张就用几张本地路径；
   *    false = 老行为，单条消息只收前 3 张。
   * 下载仍在后台跑、主链 0 等待；消息组装时查 image-path-cache，没下完的自动回退 QQ 链接。
   */
  fullDownload: boolean;
}

/** 条件注入规则 */
export interface InjectRuleConfig {
  id: string;
  name?: string;
  enabled: boolean;
  conditions: {
    hasImage: boolean;
    hasLink: boolean;
    contentRegex: string;
    contentKeywords: string[];
    matchScope: 'any' | 'all';
  };
  prompt: string;
}

/** 定时唤醒时刻任务(M3): 一条时刻记录, 挂在某个目标(群/人)下面 */
export interface ScheduledWakeTask {
  id: string;
  /**
   * 触发方式（2026-11-01 新增，向后兼容：没这个字段 = `daily`）：
   * - `daily`：每天到 `time` 触发（原来的行为）
   * - `once` ：到 `dueAt` 这个时刻触发一次，之后由 `schedule-state.json` 记 `"DONE"` 标死
   */
  kind?: 'daily' | 'once';
  /** 每天触发时刻, 24h 本地时区 "HH:MM"（kind=daily 用；once 时仅作展示） */
  time: string;
  /** kind=once 用：触发时刻的毫秒时间戳（本地时区解释，由面板填） */
  dueAt?: number;
  enabled: boolean;
  /** 可选: 指定这次想让她聊的方向(空=自由发挥) */
  prompt?: string;
}

/** 定时唤醒目标(M3): 一个群/一个人, 号码只填一次, 下面挂多条时刻任务(分组) */
export interface ScheduleTargetConfig {
  id: string;
  /** 可选: 显示名/备注(帮认这个群/人) */
  name?: string;
  /** 目标会话: group=群(group_openid) / c2c=私聊(用户 openid) */
  scope: 'group' | 'c2c';
  targetId: string;
  tasks: ScheduledWakeTask[];
}

export interface ScheduleConfig {
  targets: ScheduleTargetConfig[];
}

// ── botplay 互动事件装配器(2026-09-08, 设计见 参考文档/botplay互动事件装配器_设计完整稿.md) ──

/** botAction 行为类型: reply_text=回指定文本 | jump_url=跳转(官方action.type=0) | callback=仅回调结算无bot回复 | command=点击执行斜杠命令(host侧直发) */
export type BotplayActionType = 'reply_text' | 'jump_url' | 'callback' | 'command';

/** llmEffect.mode 三档: no_append=纯bot行为AI不知 / append_silent=记录不唤醒 / append_wake=记录并唤醒AI */
export type BotplayEffectMode = 'no_append' | 'append_silent' | 'append_wake';

/** perm.type: all=所有人 / triggerer=仅触发者本人 / owner=主人白名单 / users=指定openid列表 */
export type BotplayPermType = 'all' | 'triggerer' | 'owner' | 'users';

/** 一个按钮的完整定义 */
export interface BotplayButtonConfig {
  /** 按钮 id(回调 data 编码 事件id::按钮id; 建议 [a-zA-Z0-9_-] 避免分隔符冲突) */
  id: string;
  /** 按钮显示文字 */
  label: string;
  /** 点击后显示文字(visitedLabel), 留空=label */
  visitedLabel?: string;
  /** 0灰 1蓝 */
  style?: number;
  /** 点击后 bot(非LLM)直接做什么 */
  botAction: {
    type: BotplayActionType;
    /** reply_text 用(文本); command 用(斜杠命令名, 如 bot-status) */
    text?: string;
    /** jump_url 用 */
    url?: string;
  };
  /** 点击事件对 LLM 的影响(自定义三档) */
  llmEffect?: {
    mode: BotplayEffectMode;
    /** 自定义记录文本模板, 支持 {label} 占位; 空=默认可读描述 */
    contextText?: string;
  };
}

/** 一个可装配互动事件 */
export interface BotplayEventConfig {
  /** 事件唯一 id(斜杠触发用; 建议 [a-zA-Z0-9_-]) */
  id: string;
  /** 显示名(/botplay 列表显示) */
  name: string;
  /**
   * 卡片正文 markdown 模板(2026-09-10 M4): 支持 {name} 占位;
   * 空=默认模板(## 🎮 事件名 + 固定引导文案)。
   * 可嵌网络图 ![text #wpx #hpx](url); 按钮点击回调由按钮配置驱动。
   */
  contentText?: string;
  /** 接受点击数: 0=不限; N=单次触发实例最多点 N 次(点满失效) */
  maxClicks?: number;
  /** 发卡后有效期(秒): 超时按钮不再受理 */
  expireSec?: number;
  /** 每行几个按钮(Phase2: 1~10, 默认1=竖排; QQ 实测上限 5行×10列, 10列时每键建议仅填1字) */
  buttonsPerRow?: number;
  /** 权限自定义(默认 all; triggerer=仅触发者本人) */
  perm?: {
    type: BotplayPermType;
    /** users 时填 openid 列表; owner 时可用(留空=取群主白名单) */
    userIds?: string[];
  };
  /**
   * 自定义事件模块文件名(2026-10-05): 填了 ⇒ 本事件由 AI 写的 JS 模块驱动,
   * 放在 {dataRoot}/.qqbot-extensions/botplay/<file>; 卡片按钮与点击行为都走模块钩子,
   * dock 编辑器对这类事件不再显示编辑表单(改为"模块路径 + 重载 + 看源码")。
   * 空/缺省 = 普通事件(走原来的按钮配置)。
   */
  file?: string;
  buttons: BotplayButtonConfig[];
}

/** QQ 群管理(2026-09-05): 总开关 + 主人 openid 白名单(空=不校验; 建议填主人与常用小号) */
export interface GroupAdminConfig {
  enabled: boolean;
  owners: string[];
  /**
   * 对话内"默认管理群"(group_openid): QQ 群会话里工具取当前群;
   * web/非群会话时工具回退用它 —— "对话里管一个群"不依赖会话形态(2026-09-05 主人定)。
   * 多群管理走设置 UI ⑥(P3 选群), 此字段只承载对话内单群。
   */
  manageGroup: string;
  /**
   * 订阅入群申请事件(GROUP_JOIN_REQUEST, intent GROUP_MEMBER_EVENT 1<<24)。
   * ⚠️ 涉及 gateway intents(连接建立时确定)→ **改后必须重启才生效**, 不是 live 热改。
   * 需要机器人为该群管理员才会推送; 若官方未授权该 intent, 连接可能被拒(4914/4915)。
   */
  watchJoinRequests: boolean;
  /** 收到新入群申请事件时是否在该群内发一条 bot 提醒消息(默认开; 需机器人=该群管理员) */
  notifyInGroup: boolean;
  /**
   * 群组管理器会话 id(2026-09-09 M2): 该机器人各群的"群事件"(入群申请/新成员加入/机器人被拉群)
   * 汇总注入到这一个会话(dock 群组管理 tab 一键设为当前 web 会话; 该会话须绑定某 QQ 群/私聊,
   * 注入姿势=whenIdle 回合空闲后 append user/message 不唤醒 —— web 流可见、不坏聊天记录)。
   * 配置了且注入成功 → 不再在该群内发提醒(统一收 hub, 避免重复打扰)。
   */
  hubSessionId: string;
  /** 群事件转发到群组管理器的开关(默认开; 置 false 后只在原群内提醒) */
  hubNotify: boolean;
  /**
   * 入群申请轮询(2026-09-09 主人定, 事件驱动的兜底):
   * 事件订阅依赖"机器人为群管理员"且可能漏推; 轮询定时拉取各群审批列表,
   * 攒够 minCount 个待审批就唤醒 LLM(伪造【审批轮询】入站消息走 handleInbound),
   * AI 按主人指令通过/拒绝 —— 不自动批, 唤醒后听主人的。
   */
  pollJoinRequests: {
    enabled: boolean;
    /** 轮询间隔(分钟), ≥1 */
    intervalMin: number;
    /** 待审批数 ≥ 此值才唤醒(攒批防打扰) */
    minCount: number;
    /** 达到阈值后是否唤醒 LLM(伪造入站消息; false=只落盘/通知, 不唤醒) */
    wakeLlm: boolean;
    /** 轮询到待审批时是否注入群组管理器会话(web 可见) */
    hubNotify: boolean;
    /** 是否同时在原群(普通群会话)发提醒。false=只注入群组管理器会话, 普通群不打扰 */
    notifyGroup: boolean;
    /** 是否唤醒普通群(申请所在群)会话的 AI(2026-09-11 主人要求与唤醒群管 AI 分开设置) */
    wakeGroup: boolean;
  };
  /**
   * 自动撤回（2026-10-20 主人定）: 命中关键词/附件类型就**立刻撤回**（不走 AI），可选顺带禁言。
   * `mode`:
   *   · `'keep'` = 消息仍然进 AI 上下文（只从聊天记录里消失）—— 默认，最安全；
   *   · `'drop'` = 连 AI 都不看（在**入站扩展之后**拦截，不破坏扩展契约）。
   */
  autoRecall: {
    enabled: boolean;
    mode: 'keep' | 'drop';
    /** 关键词（子串匹配正文；命中任一即撤回） */
    keywords: string[];
    /** 按附件类型命中（空数组=不按类型筛） */
    kinds: Array<'text' | 'image' | 'voice' | 'video' | 'file'>;
    /** 同时禁言发送者的秒数（0=不禁言） */
    muteSeconds: number;
    /** 演练：只记日志不真撤 */
    dryRun: boolean;
  };
}

/** Web 设置可编辑子集(不含 appId/appSecret 等敏感/底层字段) */
export interface EditableConfig {
  /**
   * ★ 2026-12-10（主人反馈：面板勾了没效果）：**私聊流式输出**。
   *   之前 ConfigSchema 里有、但 EditableConfig 没带上 ⇒ 面板写进自有存储的 `streaming`
   *   既不被 dsh 设置系统认，也不会 sync 进 live config，永远走默认 false。
   */
  streaming?: boolean;
  /** 私聊思考/调用工具超 1.5s 时推送「对方正在输入…」(msg_type=6，默认 true) */
  c2cTypingNotify?: boolean;
  /** 每日定时任务宽限补发窗口（分钟，默认 30；0=仅准点触发，不跨午夜） */
  schedulerCatchUpMin?: number;
  /** 开发者为群主/管理员的群 openid 白名单（填写 '*' 表示全部群）；命中的群放宽同一 msg_id 被动回复上限至 48 条（官方 50 条） */
  highPassiveQuotaGroups?: string[];
  /** 插件数据根目录(可选; 缺省=cwd): 表情包/.qqbot/.qqbot-extensions 统一挂其下, 与工作区其他文件分离 */
  dataRoot?: string;
  behavior: BehaviorConfig;
  groupAdmin: GroupAdminConfig;
  sticker: {
    gates: StickerGatesConfig;
    /** 新图后台自动识图打标(消耗视觉额度; 默认关, 开=后台自动) */
    autoTagEnabled?: boolean;
    /** 视觉引擎命令模板(留空自动探测) */
    visionCli?: string;
    /** 一条消息里的图是否全部下载（默认开；老行为=只收前 3 张）· 审核 S6 补 */
    fullDownload?: boolean;
  };
  injectRules: InjectRuleConfig[];
  /** 图片消息是否自动追加「看图」内置提示(默认 true)。关掉=不再注入「请把 URL 传给识图工具」那条
   *  —— 模型自己就能读图时可以关它。 */
  imageHint?: boolean;
  /** 出站清洗：行首时间头（issue #72，默认 true）。开=剔掉模型从入站时间头学来的 `[YYYY-MM-DD …HH:MM]` / `[HH:MM]` */
  stripTimeHead?: boolean;
  /** 出站清洗：`【表情: XX】` 占位符（issue #72，默认 true）。官方 API 发不了 face，模型会照抄这段可读文本 */
  stripFacePlaceholder?: boolean;
  /** 回合异常时往群里发什么（issue #73，默认 notify）：notify=原文 / friendly=一句人话 / silent=不发 / regex=按下面正则拦截 */
  turnErrorMode?: 'notify' | 'friendly' | 'silent' | 'regex';
  /** `turnErrorMode: 'regex'` 的匹配式（不区分大小写，匹配 code+message）。留空=不拦截 */
  turnErrorSilentPattern?: string;
  /** 按渠道覆盖回合异常策略（issue #77）：`{ group: 'silent', c2c: 'notify' }`；空串=不覆盖 */
  turnErrorModeByScope?: { group?: string; c2c?: string };
  /** 工具报错策略（issue #77，默认 notify）：notify=原文 / friendly=一句人话 / silent=不发 / regex=按下面正则拦截 */
  toolErrorMode?: 'notify' | 'friendly' | 'silent' | 'regex';
  /** `toolErrorMode: 'regex'` 的匹配式（不区分大小写，匹配渲染后的 ❌ 文本）。留空=不拦截 */
  toolErrorSilentPattern?: string;
  /** 按渠道覆盖工具报错策略（issue #77）：`{ group: 'silent', c2c: 'notify' }`；空串=不覆盖 */
  toolErrorModeByScope?: { group?: string; c2c?: string };
  /**
   * 扩展调 `send()` **没给 target** 时，是否回落到"最近一次出站的会话"（issue #78，默认 **false**）。
   *
   * 旧行为是回落 ⇒ 多会话并发下会串台（实测：私聊任务的思考草稿发进了无关的群）。
   * 业界（Slack/Telegram/Discord）都是"没有 channel 就拒发"。要兼容旧扩展再打开。
   */
  outboundLastCtxFallback?: boolean;
  /**
   * 数学公式 / 彩色字提示（默认 false，2026-11-20 主人要）。
   *
   * 勾上后往系统提示词里注入一段提醒：QQ 支持 LaTeX，可以输出 `$…$`（行内）或 `$$…$$`（独占行居中），
   * 用 `\textcolor{#hex}{…}` 上色。
   *
   * ⚠️ 前提：客户端要支持（新版 QQ 可以；旧版会显示成源码）。所以默认关。
   */
  latexHint?: boolean;
  /**
   * 会话类型标注（issue #79，默认 **true**）。
   *
   * 私聊与群聊的注入格式几乎同构，模型会靠猜（实测把私聊判成群聊）。
   * 开启后，每个会话**第一次**给模型注入一条独立的事件（`source.kind = 'qqbot:session-kind'`）：
   *   `[当前会话] 渠道=QQ 群聊 · 群名「xxx」` / `渠道=QQ 私聊 · 对方「xxx」`
   * 群名走官方 `GET /v2/groups/{openid}/info`、昵称走 `GET /v2/users/{openid}/info`（都带缓存）；
   * 取不到就只写渠道，不编名字。
   */
  sessionKindHint?: boolean;
  /**
   * 开新档时自动归档旧会话（默认开）。
   * `/new`、`/bot-new`、换模型 fork 出新档时，把被取代的旧会话写进宿主 `archivedSessionIds`；
   * 旧档仍可被 QQ 消息拉回可见（unarchiveSession 那条腿不动）。
   */
  archiveOnNewSession?: boolean;
  /** 会话空闲回收时间（**分钟**；0=永不回收）。面板「会话设置」改这个，优先于毫秒级的 sessionIdleTimeout */
  sessionIdleTimeoutMin?: number;
  /** 历史图片不重发(默认开): 只把**本插件聚合出来**的图片在历史里换成文字占位, 别的图一律不动 */
  imageOffload?: boolean;
  /**
   * 把**已进上下文**的 QQ 图片 URL 换成本地路径（2026-11-26，默认关）。
   *
   * 图片是后台下载的，消息组装时可能还没下完 → 上下文里留的是 QQ 临时长链接。
   * 开启后每次 pre-step 用 `surfaceOp: { op:'replace', start, end }` 把**尾部消息**
   * （上一回合结束之后、下一回合开始之前那几条）里能命中的 URL 改成本地路径。
   * 只处理尾部：历史深处的旧链接多半已被 offload 压成文字占位，改它们只会堆事件。
   */
  imagePathSurface?: boolean;
  /**
   * 是否在消息末尾注入「小传提醒」（2026-11-26，issue #94）。
   * 那段提示是让她主动问「要不要记一下这个人」。关掉 = 不再注入。
   * 注意它属于**行为**开关，放「设置」页，不跟工具可见性放一起。
   */
  selfDisclosureHint?: boolean;
  /**
   * 工具与界面的可见性（2026-11-26，issue #94）。
   *
   * 解决的问题：只用私聊的用户没有群、不做群管理，但 32 个内置工具和 7 个 dock 标签
   * 无条件全部生效 —— 群工具的 describe 每轮都占 context，dock 里还挂着用不上的标签。
   * 以前只能每次升级手动改打包后的 dist。
   *
   * 规则：`overrides[name]` ＞ `classes[类]` ＞ 默认 true。
   * 默认全开 ⇒ 未配置的用户行为与旧版**逐字一致**。
   */
  visibility?: VisibilityConfig;
  /** 图片聚合(issue #40): 把连续收到的几张图拼成一张长图, 随唤醒消息一起进上下文。仅对**声明 image 输入**的模型生效 */
  imageAggregate?: {
    /** 总开关(默认关) */
    enabled?: boolean;
    /** 聚合数量上限(1~8, 默认 4): 环形缓冲, 最新的排最下面, 旧的排最上面 */
    max?: number;
  };
  /** 引用消息总开关(默认 true): 开=入站消息带短消息号(台账索引) + 引用消息附原文 + 注入引用指令, 出站支持 [rf:短号] 标签 */
  messageReference?: boolean;
  /** 本地小模型(省 token; 2026-09-13 主人定): 开=本地先筛(价值评分/语义搜索), 模型缺失/加载失败则静默关闭 */
  localModel?: {
    enabled?: boolean;
    /**
     * **附件唤醒开关**（2026-09-15 主人定）：按附件类型决定"是否无视分数直接唤醒"。
     *
     * 起因：主人问「视频和文件不算是图片，为什么也默认唤醒了？」——
     *   原来收集"图片 URL"时不区分格式（只要是 QQ 多媒体链接就收），视频/文件跟着"带图一律不拦"沾了光。
     *
     * `true` = 该类附件无视分数直接唤醒；`false`/缺省 = 走正常评分。
     *   · `image` 默认 true（群友发图常是给她看的；图片本来也没文字可评）
     *   · `video`/`voice`/`file` 默认 false（视频/文件没文字就没分；语音有转录文字就用文字评）
     * ⚠️ 无分数时（纯附件）：**只有该类允许放行才唤醒** —— 否则"取消勾选"等于没勾。
     */
    attachmentPassthrough?: {
      image?: boolean;
      video?: boolean;
      voice?: boolean;
      file?: boolean;
    };
    /** 模型目录(留空=默认 {DSH_HOME|~/.dsh}/models/bge-small-zh) */
    modelDir?: string;
    /** 价值评分模式(账号默认): off=不评分 / log=只记录(默认) / block=低分不唤醒 */
    valueGate?: 'off' | 'log' | 'block';
    /** 价值评分门槛(0~1): 近邻相似度低于此值视为不值得回应 */
    valueMinScore?: number;
    /** 单会话覆盖(2026-09-13): key = "group:<群openid>" / "c2c:<私聊openid>"; 未覆盖则继承账号默认 */
    /** 兜底: 小模型不可用时改用纯程序(字符 n-gram)算向量(安卓等无 ONNX 环境仍可用) */
    lexicalFallback?: boolean;
    overrides?: Record<string, { enabled?: boolean; valueGate?: 'off' | 'log' | 'block'; valueMinScore?: number }>;
  };
  /** 群聊常驻守则(默认含表情包礼仪; QQ 通道级注入, 跨 preset 不碰 persona) */
  groupPrompt?: string;
  /** 定时唤醒任务(M3) */
  schedule: ScheduleConfig;
  /** QQ 远程审批开关(live 热生效: 对"保存后的新审批请求"即时生效, 无需重启) */
  enableApprovals?: boolean;
  /** 扩展工具按需取用(默认开): 全局只挂 gain_qq_tools 元工具; 关掉=全部 expose:'all' 工具全量全局注册 */
  extMetaTool?: boolean;
  /** QQ 权限申请等待时长(ms), 超时自动拒绝 */
  approvalTimeoutMs?: number;
  /** 出站模式: adaptive=适配主动(默认; 前5次带msg_id被动回复后自动转主动), detail=详细主动(adaptive 发送行为 + 额外推送工具调用/结果), passive=全被动回复, silent=完全不出站(思考但不发), nothink=完全不思考(QQ入站不唤醒LLM, 仅记录; 仅设置页可配防自锁) */
  outboundMode?: 'adaptive' | 'active' | 'passive' | 'detail' | 'silent' | 'nothink';
  /**
   * web 回合静默（2026-11-05 主人定，出站模式那一栏的附加勾选）：
   *
   * 勾上后，**不管出站模式是什么**，只要这一回合是用户在 DSH 的 web/桌面界面里发起的
   * （`record.turnOrigin !== 'qq'`），它的**正文块就不到 QQ**（只留在 DSH 里）。
   * 两个例外：
   *  - 该回合中途**插话**了（QQ 里有人插话）⇒ 从此**全部放行**直到回合结束；
   *  - 这一块带媒体标记（图片/文件/视频/语音）⇒ 照常发；工具调用也不受影响。
   */
  webTurnSilent?: boolean;
  /** botplay 互动事件列表(dock「🎮 互动事件」装配器编辑; live 热更, 无需重启) */
  botplayEvents: BotplayEventConfig[];
}

/**
 * 群聊默认常驻守则(表情包礼仪, P2 品味层)。
 * 由 qqbot 通道注入 agentBody(scope=group 时), 所有走 QQ 的 preset 通用, 不修改任何 persona。
 */
export const DEFAULT_GROUP_PROMPT = [
  '【表情包礼仪】你有一座本地表情包库(群友存的图,带标签)。想用表情包回应时先调 list_stickers 搜库,命中后再用 send_media 发出,别发没把握的图。',
  '只在群里正热闹、情绪正浓时,才在回复末尾附 0~1 张:满屏哈哈/笑死(爆笑)、大家"确实/我也是"(共鸣)、有人抛梗你能接住(接梗)、有人当面夸你(被夸)、轻度吐槽可以接治愈/滑稽图。',
  '绝不发:冷场没人接话、正事/技术问答/找资源、吵架互怼中、对方难过或聊严肃事、私聊。',
  '出手前自检,缺一不发:①库里有 9 成贴切的图;②发出来群友会心一笑;③这轮没发过、今天这群没刷过图。',
  '把图删掉话照样完整;一次最多一张;发离谱/冒犯/色气/羞辱人的图=人设崩塌,永远不许。',
  '【提问卡片(ask_user_question)·QQ】在 QQ 会话里调用 ask_user_question 提问:选项会以按钮卡片发出,可点权限默认只绑「当前对话发起者本人」(群聊=刚与你对话的那位群友,私聊=对方),只有 TA 能点、别人点了会被拒,不会误答;同一问题会同步出现在 Web 浮层,任一端作答即结算、另一端自动失效。**可以显式指定某位群友来答(指定权限)**:把 `<@对方openid>` **或 `<@对方昵称>`** 直接写进本次提问的 question(或 header)文本里(例如 question 写成「<@对方openid> 要帮你找这个游戏吗?」或「<@请输入文本> 要帮你找这个游戏吗?」),卡片权限就会精确绑给该群友——只有 TA 能点。昵称写法 2026-09-24 起支持(走本地群成员台账解析,即在群里发过言/申请过入群的人;查不到或多人同名有歧义时不指定,请改用 32 位 openid);question/header 里没写 `<@...>` 标注、但唯一提到某位群友昵称时同样算点名。也可以先按【@ 人的方法】点名 TA 再提问(效果等同)。不确定该问谁、或想让对方自己答时才不写(保持默认给当前对话者)。',
].join('\n');

/**
 * 通道固定注入上下文(2026-09-09): 与可编辑群守则(groupPrompt)无关、无条件注入每个 QQ 会话,
 * 保证任何 AI/任何预设都会收到 QQ 通道的基础使用规则(即使群守则被清空/覆盖)。
 */
export const FIXED_CHANNEL_CONTEXT = [
  '【@ 人的方法】当你要对特定某人说话，在回复文本里直接写 <@对方openid>（无斜杠）就能在 QQ 群里 @ 到对方（高亮显示），例如 <@0123456789ABCDEF0123456789ABCDEF> 起床啦。如果别人@你，你用 @对方 回复；也可以主动 @别人。 **@全体成员**：在回复正文里写 <qqbot-at-everyone />（半角尖括号，QQ 官方语法）就会被渲染成真正的「@全体成员」。⚠️ 这是打扰全群的动作 —— 只在主人明确要求、或有紧急公告要发时才用；普通聊天、回答某个人的问题一律不要用。',
  '【提问卡片·指定回答者】调用 ask_user_question 时，若要**只有某人**能回答，必须在该问题的 header 或 question 文本里写 <@对方的32位openid>（无斜杠）。只写 <@昵称> 仅在"该昵称在群成员台账里唯一命中"时才生效（台账=在群里发过言的人），否则会退化成全员可点；拿不到 openid 时宁可不写（默认只绑"刚和你对话的那位"）。卡片上还会带一个「🙋 我来回答」按钮：**所有人都能点，点一次即把回答权转移给点击者**，用于问错人/被问的人不在的场景。',
  // ★ 2026-10-13 主人指出（真机踩到）：原句把"两端加方括号"当**括号注释**写在后面，
  //   模型很容易漏掉方括号 ⇒ 写出来是裸文本 `MEDIA:image|D:\...`，富媒体不生效、还会原样发给群友。
  //   改法：把**带方括号的完整写法**直接写进语法行 + 给一条示例，让"方括号必须出现"无法忽略。
  '【富媒体】你在 QQ 里能真的发图/文件/语音/视频 —— 语法**必须带英文方括号**（漏了方括号=不生效，会当普通文字发出去）：',
  '  · 发图：[MEDIA:image|本地绝对路径或 http(s) 网址]　例：[MEDIA:image|D:\\pics\\cat.png]',
  '  · 发文件/语音/视频同理：[MEDIA:file|路径]　[MEDIA:voice|路径]　[MEDIA:video|路径]',
  '  · 撤回自己刚发的消息：单独输出一行 [RECALL]',
  '  这些标记本身不会显示给群友（发出去的只有媒体本身）。',
  // ★ 2026-10-29（issue #28）：群消息是「记录」，不是等模型接的剧本。
  //   闸门把回合劈成两段后（待回消息被挤到中间），最容易出现"续写聊天记录/代写群友台词"，
  //   出站又不清洗，编出来的 `[小明] xxx` 会原样发进群，看起来像群里真有人说话。
  '【输出契约】你只写**自己这一条**要说的话（"一条"指一个角色，**不限制消息条数** —— 要拆成多条连发请用下面的 text_wait）：不要扮演群友、不要替别人写台词、不要输出 `[昵称] …` 形式的对话行、不要续写聊天记录。群消息是别人说过的话（记录），不是等你去接着演的剧本。调完 reply_gate 放行之后尤其如此 —— 只回答当前那条，别把后面的对话一起编出来。',
  // ★ 2026-12-05（issue #122 + 主人定）：分条发言的规则原来**哪儿都没有** ——
  //   grep text_break 在固定注入里零命中，模型只能从工具 description 里猜，于是 47/47 次
  //   都是"正文还没写就先打一个断点"（空正文收尾，正是 DSML 残留最高发的姿势）。
  //   现在改成正文式约定 + text_wait（等 N 毫秒），顺序写死：先说话、再停、再说。
  //   ⚠️ 位置放在【富媒体】整块之后（子代理审查发现：原来插在块中间，把收尾行隔开了）。
  '【分条发言】要拆成多条连发时，用 text_wait 当断点：先写一段正文，再调用 text_wait（ms=停顿毫秒，常用 600~1500），等它返回后继续写下一段 —— 对方会先收到上一段，隔一会儿再收到下一段。正文还没写时不要调用它（那等于"还没开口先停一下"，会把这轮该说的话挤丢）；一次回复最多用 2~3 次。',
].join('\n');

/**
 * 数学公式 / 彩色字提示（2026-11-20 主人要，配置项 `latexHint` 控制，默认关）。
 *
 * **内容固定**，所以跟群守则同频、共用同一套去重（拼进 rules，指纹自然跟着变）。
 * 只有清空上下文 / 开关切换时才重注 —— 不是小传那种"每轮都可能变"的东西。
 */
export const LATEX_HINT_BLOCK = [
  '【LaTeX】QQ 支持 LaTeX 渲染，需要的时候可以这样写：',
  '- 行内公式：$E=mc^2$（跟正文排在一起，不另起一行）',
  '- 独占行居中：$$\\frac{a}{b}$$',
  '- 彩色字：$\\textcolor{#E74C3C}{\\text{重点}}$',
  '只在写公式、列关键数据、需要视觉强调时用；日常闲聊别用。',
  '有些客户端（旧版 QQ）不渲染，会把它显示成源码。',
].join('\n');

/**
 * 引用消息能力说明(2026-09-13 主人定; 短消息号版): 开启 messageReference 时随群守则一起注入。
 * 教 AI ①入站消息带短"消息号"(如 #0913a) ②出站用 [rf:消息号] 引用对方。
 */
export const REFERENCE_CONTEXT = [
  `【发图组·正文直接发图】DSH 支持在回复正文里直接写 markdown 图片，前端会照样渲染成图；本插件也会把它原样转发到 QQ（本地路径自动上传，不需要任何工具）。`,
  `· 一张图：![说明 #宽px #高px](地址) —— 本地路径可省尺寸（插件读文件头自动补）；**外链图必须写**（缺了 QQ 不渲染），不想算就写 #0px #0px（自适应原比例）。`,
  `· 图组（小剧场/分镜）：一行一张、连续几行，中间可夹一句当前情说明，QQ 侧会按顺序渲染成一屏。`,
  `· 本地路径（D:/… 或 D:\… 或 file:///…）：插件自动上传成 qqbot-media 引用；单机器人上限 100 张，满了自动删最早的。`,
  `· http(s) 图片原样保留（QQ 直接加载）；已是 qqbot-media:// 的引用原样透传。`,
  `· 配表情包最顺手：list_stickers 搜到图 → 把它的本地路径写进正文 → 图组出来，比连发 send_media 更像翻漫画。`,
  `· 失败策略：正文里图传不上去会原样留在文字里（不阻断本条），不会吞掉你的文字。`,
  '【引用消息】本群已开启引用能力(可在设置关闭): 每条入站消息都带一个"消息号"(形如 #0913a, 很短)。',
  '想让自己的回复"引用"某条消息: 在回复正文里写 [rf:消息号](两端加英文方括号), 如 [rf:0913a] —— 这条回复就会以"引用"形式发出, 对方能看到你引用了他那条消息。消息号就是入站消息标签里 # 后面那一小串。',
  // 注(2026-09-13 主人定): 样例库的用法**不写进守则**(常驻注入会每轮占 token) ——
  // 面板「让ai写」按钮本身就是**注入一条消息**, 路径/格式/做法全写在那条消息里, 零常驻开销。
].join('\n');

// ── 共享字段子 schema(主 ConfigSchema 与 EditableConfigSchema 复用) ──

/** 本地小模型(2026-09-13 主人定): 零 token 的本地语义能力(价值评分 / 表情包语义搜索), 模型缺失时静默降级 */
const localModelSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('智能回复(本地小模型, 省 token): 开=本地先筛(价值评分/表情包语义搜索); 模型缺失或加载失败自动关闭'),
  modelDir: Schema.string().default('').description('模型目录(留空=默认 {DSH_HOME|~/.dsh}/models/bge-small-zh)'),
  valueGate: Schema.union(['off', 'log', 'block']).default('log').description('价值评分模式(账号默认): off=不评分 / log=只记录分数 / block=低分不唤醒AI(消息仍进上下文)'),
  valueMinScore: Schema.number().min(0).max(1).default(0.5).description('价值评分门槛(0~1, 越高越安静): 近邻相似度低于此值视为不值得回应'),
  lexicalFallback: Schema.boolean().default(false).description('兜底(实验): 小模型不可用时改用纯程序(字符 n-gram + TF)算向量 —— 安卓等缺 ONNX 原生后端的环境仍可用价值评分与语义搜索; 只衡量字面相似, 门槛需按新分布重标'),
  // 附件唤醒开关（2026-09-15 主人："视频和文件不算是图片，为什么也默认唤醒了"）
  //   ⚠️ 必须在这里声明 —— settings 走 Schema 校验，**未声明的字段会被直接丢掉**，
  //      表现就是"面板勾了保存、重载又跳回默认"（跟上次漏返回 valueGate 是同一类坑）。
  attachmentPassthrough: Schema.object({
    image: Schema.boolean().default(true).description('图片: 勾上=无视分数直接唤醒(默认开, 群友发图常是给她看的)'),
    video: Schema.boolean().default(false).description('视频: 勾上=无视分数直接唤醒(默认关, 走评分)'),
    voice: Schema.boolean().default(false).description('语音: 勾上=无视分数直接唤醒(默认关; 有转录文字就按文字评)'),
    file: Schema.boolean().default(false).description('文件: 勾上=无视分数直接唤醒(默认关, 走评分)'),
  }).description('附件唤醒开关: 勾上的类型不管分数都唤醒她; 没勾的交给评分(没文字就没分 → 不唤醒)'),
  // 单会话覆盖(2026-09-13 主人要求: "单会话设置"就得能按会话单独设):
  // key = "group:<群openid>" 或 "c2c:<私聊openid>"; 未覆盖的键自动继承账号级默认。
  overrides: Schema.any().default({}).description('单会话覆盖(dock「单会话设置」保存到这里)'),
}).default({
  enabled: true,
  modelDir: '',
  valueGate: 'log',
  valueMinScore: 0.5,
  lexicalFallback: false,
  attachmentPassthrough: { image: true, video: false, voice: false, file: false },
  overrides: {},
});

const debounceSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('延迟聚合总开关(防"连发N句只回第一句": 消息先攒窗口, 人停口或攒够条数才一次综合回)'),
  silenceSec: Schema.number().min(0).default(3).description('最近说话者停止发言几秒后开口(默认3; 0=不停顿)'),
  maxMsgs: Schema.number().min(1).default(10).description('窗口攒满几条立即开口(默认10), 不等对方停'),
  mentionDelayed: Schema.boolean().default(true).description('@bot 消息是否也走延迟(默认是; 不勾=@到秒回)'),
  busySendMode: Schema.union(['queue', 'interject']).default('queue').description('回合进行中(她正在思考/输出)群友新消息怎么办: 排队=攒着等这轮回完再整批看(默认, 现状); 插话=照样先聚合, 但不等回合结束, 直接在回合内的轮次之间插进去(每次插话都带一句"先做完当前任务"的轻提示)'),
}).default({
  enabled: true,
  silenceSec: 3,
  maxMsgs: 10,
  mentionDelayed: true,
  busySendMode: 'queue',
}).description('延迟聚合(独立于冷却的另一套机制)');

const behaviorSchema = Schema.object({
  freeIntervalSec: Schema.number().min(0).default(60).description('群普通消息回复间隔(秒),0=不限制'),
  mentionIntervalSec: Schema.number().min(0).default(0).description('@bot回复间隔(秒),0=立即回'),
  directIntervalSec: Schema.number().min(0).default(0).description('私聊回复间隔(秒),0=不限制'),
  debounce: debounceSchema,
}).default({
  freeIntervalSec: 60,
  mentionIntervalSec: 0,
  directIntervalSec: 0,
  debounce: {
    enabled: true,
    silenceSec: 3,
    maxMsgs: 10,
    mentionDelayed: true,
    busySendMode: 'queue',
  },
}).description('回复调度');

const stickerGatesSchema = Schema.object({
  enabled: Schema.boolean().default(false).description('闸门总开关,false=不限制'),
  perTurnMax: Schema.number().min(0).default(0).description('每轮最多发送张数,0=不限'),
  perWindowSec: Schema.number().min(0).default(600).description('频率窗口(秒)'),
  maxPerWindow: Schema.number().min(0).default(0).description('每窗口每群最多张数,0=不限'),
  dailyBudgetPerGroup: Schema.number().min(0).default(0).description('每群每日预算,0=不限'),
  dupTTLHours: Schema.number().min(0).default(0).description('同图去重(小时),0=关'),
  activityWindowSec: Schema.number().min(0).default(3600).description('活性窗口(秒)'),
  activityMinMsgs: Schema.number().min(0).default(0).description('活性窗口消息下限,0=不要求'),
  bannedGroups: Schema.array(Schema.string()).default([]).description('禁发群group_openid'),
  libRoots: Schema.array(Schema.string()).default([]).description('表情包路径白名单(追加)'),
}).default({
  enabled: false,
  perTurnMax: 0,
  perWindowSec: 600,
  maxPerWindow: 0,
  dailyBudgetPerGroup: 0,
  dupTTLHours: 0,
  activityWindowSec: 3600,
  activityMinMsgs: 0,
  bannedGroups: [],
  libRoots: [],
}).description('表情包主动发送闸门(默认不限制)');

const injectRuleItemSchema = Schema.object({
  id: Schema.string().required().description('规则ID'),
  name: Schema.string().description('规则名'),
  enabled: Schema.boolean().default(true).description('开关'),
  conditions: Schema.object({
    hasImage: Schema.boolean().default(false).description('消息含图片'),
    hasLink: Schema.boolean().default(false).description('消息含链接'),
    contentRegex: Schema.string().default('').description('正文正则,空=不启用'),
    contentKeywords: Schema.array(Schema.string()).default([]).description('关键词(任一命中)'),
    matchScope: Schema.union(['any', 'all']).default('any').description('any=任一命中;all=全部满足'),
  }),
  prompt: Schema.string().required().max(400).description('注入的系统提示文本(≤400字)'),
});

/** 一条时刻任务(挂在某个目标分组下) */
const scheduleTaskSchema = Schema.object({
  id: Schema.string().required().description('任务ID(唯一)'),
  time: Schema.string().required().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).description('每天触发时刻(24h本地时区 HH:MM)'),
  enabled: Schema.boolean().default(true).description('启用'),
  prompt: Schema.string().description('可选: 想让她聊的方向(空=自由发挥)'),
}).default({
  id: '',
  time: '09:00',
  enabled: true,
  prompt: '',
}).description('定时时刻');

/** 一个目标(群/人), 号码填一次, 下面挂多个时刻 */
const scheduleTargetSchema = Schema.object({
  id: Schema.string().required().description('目标ID(唯一)'),
  name: Schema.string().description('备注名(可选,帮认这个群/人)'),
  scope: Schema.union(['group', 'c2c']).default('group').description('group=群 / c2c=私聊'),
  targetId: Schema.string().required().description('目标: 群group_openid 或 用户openid'),
  tasks: Schema.array(scheduleTaskSchema).default([]).description('该目标下的定时时刻列表'),
}).default({
  id: '',
  name: '',
  scope: 'group',
  targetId: '',
  tasks: [],
}).description('定时目标(群/人)');

const scheduleSchema = Schema.object({
  targets: Schema.array(scheduleTargetSchema).default([]).description('定时目标列表(每个群/人一组,下面挂时刻)'),
}).default({ targets: [] }).description('定时唤醒(M3): 每天固定时刻主动找聊天');

// ── botplay 互动事件(schema, 2026-09-08) ──
const botplayActionSchema = Schema.object({
  type: Schema.union(['reply_text', 'jump_url', 'callback', 'command']).default('reply_text').description('行为类型: reply_text=回指定文本 / jump_url=跳转 / callback=仅结算 / command=点击执行斜杠命令(如 bot-status)'),
  text: Schema.string().default('').description('reply_text: 回复文本; command: 斜杠命令名(不带/, 如 bot-status)'),
  url: Schema.string().default('').description('jump_url: 跳转链接'),
}).default({ type: 'reply_text', text: '', url: '' }).description('按钮 bot(非LLM)动作');

const botplayEffectSchema = Schema.object({
  mode: Schema.union(['no_append', 'append_silent', 'append_wake']).default('no_append').description('LLM 三档影响: no_append=纯bot行为AI不知 / append_silent=记录进上下文不唤醒 / append_wake=记录并唤醒AI'),
  contextText: Schema.string().default('').description('自定义记录文本(支持 {label} 占位); 空=默认「bot 发送了卡片, 用户点击了按钮」'),
}).default({ mode: 'no_append', contextText: '' }).description('点击对 LLM 的影响');

const botplayButtonSchema = Schema.object({
  id: Schema.string().required().description('按钮 id(回调 data 编码 事件id::按钮id; 建议 [a-zA-Z0-9_-])'),
  label: Schema.string().required().description('按钮显示文字'),
  visitedLabel: Schema.string().description('点击后显示文字, 留空=label'),
  style: Schema.number().default(1).description('0灰 1蓝'),
  botAction: botplayActionSchema,
  llmEffect: botplayEffectSchema,
}).default({
  id: '', label: '', visitedLabel: '', style: 1,
  botAction: { type: 'reply_text', text: '', url: '' },
  llmEffect: { mode: 'no_append', contextText: '' },
}).description('按钮');

const botplayPermSchema = Schema.object({
  type: Schema.union(['all', 'triggerer', 'owner', 'users']).default('all').description('权限: all=所有人 / triggerer=仅触发者本人 / owner=主人白名单 / users=指定openid'),
  userIds: Schema.array(Schema.string()).default([]).description('users 时填 openid 列表'),
}).default({ type: 'all', userIds: [] }).description('权限');

const botplayEventSchema = Schema.object({
  id: Schema.string().required().description('事件唯一 id(斜杠 /botplay 触发用; 建议 [a-zA-Z0-9_-])'),
  name: Schema.string().required().description('事件显示名(/botplay 列表显示)'),
  contentText: Schema.string().default('').description('卡片正文 markdown 模板(空=默认模板; 支持 {name} 占位; 可嵌网络图 ![text #宽px #高px](url))'),
  maxClicks: Schema.number().default(0).description('接受点击数: 0=不限; N=单次触发最多点N次(点满失效)'),
  expireSec: Schema.number().default(600).description('发卡后有效期(秒), 超时按钮失效'),
  perm: botplayPermSchema,
  buttonsPerRow: Schema.number().min(1).max(10).default(1).description('每行几个按钮(1~10, 默认1竖排; QQ 实测上限 5行×10列, 10列时每键建议仅填1字)'),
  // 自定义事件模块(2026-10-05): 填了就走 {dataRoot}/.qqbot-extensions/botplay/<file> 的模块钩子
  file: Schema.string().default('').description('自定义事件模块文件名(放 {dataRoot}/.qqbot-extensions/botplay/, 如 checkin-stats.mjs); 空=普通事件'),
  buttons: Schema.array(botplayButtonSchema).default([]).description('按钮列表(QQ限制: 最多5行)'),
}).default({
  id: '', name: '', contentText: '', maxClicks: 0, expireSec: 600,
  perm: { type: 'all', userIds: [] },
  buttonsPerRow: 1,
  file: '',
  buttons: [],
}).description('botplay 互动事件');

/** Phase1 内置演示事件(仅当用户从未配置时生效; 保存后以用户配置为准) */
const DEMO_BOTPLAY_EVENTS: BotplayEventConfig[] = [
  {
    id: 'checkin',
    name: '签到',
    maxClicks: 0,
    expireSec: 600,
    perm: { type: 'triggerer', userIds: [] },
    buttons: [{
      id: 'b1',
      label: '✅ 签到',
      visitedLabel: '已签到',
      style: 1,
      botAction: { type: 'reply_text', text: '✅ 签到成功 +1 🎉', url: '' },
      llmEffect: { mode: 'no_append', contextText: '' },
    }],
  },
  {
    id: 'fortune',
    name: '今日运势',
    maxClicks: 0,
    expireSec: 600,
    perm: { type: 'triggerer', userIds: [] },
    buttons: [{
      id: 'b1',
      label: '🔮 抽一签',
      visitedLabel: '已抽取',
      style: 1,
      botAction: { type: 'callback', text: '', url: '' },
      llmEffect: { mode: 'append_wake', contextText: '用户点击了「{name}」的抽签按钮, 想看看今天的运势' },
    }],
  },
];

const groupAdminSchema = Schema.object({
  enabled: Schema.boolean().default(false).description('QQ 群管理总开关(入群审批/禁言等; 需机器人为群管理员)'),
  owners: Schema.array(Schema.string()).default([]).description('允许操作的主人 openid 白名单(空=不校验; 群管理操作仅建议主人使用)'),
  manageGroup: Schema.string().default('').description('对话内默认管理群 group_openid(web/非群会话时群工具用它; QQ 群会话自动用当前群)'),
  watchJoinRequests: Schema.boolean().default(false).description('订阅"入群申请"实时事件(GROUP_JOIN_REQUEST)并自动提醒(改后需重启生效)'),
  peopleMemoInWeb: Schema.boolean().default(false).description('纯 web 会话（未绑定任何 QQ 会话）也注入主人小传；默认关 —— 小传是 QQ 群里的记忆，不该漫到无关会话'),
  notifyInGroup: Schema.boolean().default(true).description('收到入群申请事件时, 在该群内发一条 bot 提醒(需机器人=群管理员)'),
  hubSessionId: Schema.string().default('').description('群组管理器会话 id: 各群群事件(入群申请/新成员加入/被拉群)汇总注入此会话(dock 群组管理 tab 一键设置; 须绑定某 QQ 群/私聊)'),
  hubNotify: Schema.boolean().default(true).description('群事件转发到群组管理器(默认开; 注入成功则不再群内提醒)'),
  pollJoinRequests: Schema.object({
    enabled: Schema.boolean().default(false).description('轮询入群申请总开关(事件驱动失效时的兜底: 定时拉取各群审批列表)'),
    intervalMin: Schema.number().min(1).default(5).description('每隔几分钟拉取一次审批列表(最小1分钟)'),
    minCount: Schema.number().min(1).default(2).description('待审批人数≥此值才唤醒 LLM 处理(攒够一批再报, 防打扰)'),
    wakeLlm: Schema.boolean().default(true).description('唤醒【群管会话】AI(注入群组管理器会话并唤醒, AI 起来处理审批)'),
    hubNotify: Schema.boolean().default(true).description('注入群管会话(web 可见, 不唤醒 AI; 与 wakeLlm 互斥——唤醒优先)'),
    notifyGroup: Schema.boolean().default(false).description('通知普通群(申请所在群会话 append 一条, web 可见, 不唤醒 AI)。默认关=普通群不打扰(2026-09-11 修: 原来写死 true 与注释矛盾)'),
    wakeGroup: Schema.boolean().default(false).description('唤醒【普通群】AI(申请所在群会话的 AI 起来处理审批; 2026-09-11 主人要求与唤醒群管 AI 分开设置)'),
  }).default({
    enabled: false,
    intervalMin: 5,
    minCount: 2,
    wakeLlm: true,
    hubNotify: true,
    notifyGroup: false,
    wakeGroup: false,
  }).description('入群申请轮询(事件兜底)'),
  autoRecall: Schema.object({
    enabled: Schema.boolean().default(false).description('自动撤回总开关(命中关键词/附件类型就立刻撤, 不走 AI)'),
    mode: Schema.union(['keep', 'drop']).default('keep')
      .description('keep=消息仍进 AI 上下文(只从聊天记录里消失); drop=连 AI 都不看(在入站扩展之后拦截, 不影响扩展契约)'),
    keywords: Schema.array(Schema.string()).default([]).description('关键词: 子串匹配正文, 命中任一即撤回(一行一个)'),
    kinds: Schema.array(Schema.union(['text', 'image', 'voice', 'video', 'file'])).default([])
      .description('按附件类型命中(图片/语音/视频/文件; 空=不按类型筛)'),
    muteSeconds: Schema.number().min(0).default(0).description('同时禁言发送者秒数(0=不禁言; 需机器人为群管理员)'),
    dryRun: Schema.boolean().default(false).description('演练模式: 只记日志不真撤'),
  }).default({ enabled: false, mode: 'keep', keywords: [], kinds: [], muteSeconds: 0, dryRun: false }).description('自动撤回'),
}).default({
  enabled: false,
  owners: [],
  manageGroup: '',
  watchJoinRequests: false,
  peopleMemoInWeb: false,
  notifyInGroup: true,
  hubSessionId: '',
  hubNotify: true,
  pollJoinRequests: { enabled: false, intervalMin: 5, minCount: 2, wakeLlm: true, hubNotify: true, notifyGroup: false, wakeGroup: false },
  autoRecall: { enabled: false, mode: 'keep', keywords: [], kinds: [], muteSeconds: 0, dryRun: false },
}).description('QQ 群管理');

/** Web 设置页可编辑项的 schema(behavior/sticker.gates/injectRules/groupPrompt/schedule) */
export const EditableConfigSchema: Schema<EditableConfig> = Schema.object({
  streaming: Schema.boolean().default(false).description('私聊流式输出(默认关): 开了之后私聊回复逐字增量推送; 群聊始终不走流式; 装了出站扩展时自动回退静态发完整正文'),
  c2cTypingNotify: Schema.boolean().default(true).description('私聊显示「对方正在输入…」(msg_type=6, 默认开): 思考或调用工具超过 1.5 秒时推送输入状态'),
  schedulerCatchUpMin: Schema.number().min(0).max(720).default(30).description('每日定时任务宽限补发窗口(分钟, 默认30; 0=仅准点触发, 不跨午夜)'),
  highPassiveQuotaGroups: Schema.array(Schema.string()).default([]).description('开发者为群主/管理员的高配额群 group_openid 列表（填 * 表示全部群；命中的群同一 msg_id 被动上限放宽至 48 条）'),
  dataRoot: Schema.string().description('插件数据根目录(可选; 缺省=cwd): 表情包/.qqbot/.qqbot-extensions 统一挂其下, 与工作区其他文件分离'),
  behavior: behaviorSchema,
  groupAdmin: groupAdminSchema,
  sticker: Schema.object({
    gates: stickerGatesSchema,
    autoTagEnabled: Schema.boolean().default(false).description('新图后台自动识图打标(耗视觉额度,默认关)'),
    visionCli: Schema.string().default('').description('视觉引擎命令模板(留空自动探测)'),
    fullDownload: Schema.boolean().default(true).description('一条消息里的图全部下载(默认开): 原来每条只收前 3 张, 开=全部入队后台慢慢下; 关=老行为'),
  }).description('表情包图库'),
  injectRules: Schema.array(injectRuleItemSchema).default([]).description('条件注入规则'),
  imageHint: Schema.boolean().default(true).description('图片消息自动追加「看图」内置提示(默认开; 关掉=不再注入那条「把 URL 传给识图工具」)'),
  stripTimeHead: Schema.boolean().default(false).description('出站洗掉行首时间头(默认开, issue #72): 入站给每回合首条盖了 [YYYY-MM-DD 周四 HH:MM], 模型会内化并在回复里自己披一个; 开=发送前剔除(正则含 HH:MM 才删, 正常引用不误伤)'),
  stripFacePlaceholder: Schema.boolean().default(false).description('出站洗掉「【表情: XX】」占位符(默认开, issue #72): 官方 API 发不了 face, 入站只能转写成可读文本, 模型会照抄成裸文字'),
  turnErrorMode: Schema.union(['notify', 'friendly', 'silent', 'regex']).default('notify').description('回合异常时往群里发什么(issue #73): notify=照常发原文 / friendly=发一句人话(细节只进日志) / silent=完全不发 / regex=按 turnErrorSilentPattern 拦截, 命中的静默、其余照常'),
  latexHint: Schema.boolean().default(false).description('数学公式提示(默认关, 2026-11-20): 勾上后系统提示词里提醒模型「QQ 支持 LaTeX, 可以输出 $…$ 行内公式或 $…$ 居中公式, 也能用 \\textcolor{#hex}{…} 上色」。⚠️ 只在支持 LaTeX 的客户端生效, 旧版 QQ 会显示成源码'),
      sessionKindHint: Schema.boolean().default(true).description('会话类型标注(issue #79, 默认开): 每个会话首次注入一条「渠道=QQ 群聊/私聊 + 群名或对方昵称」。群名走 GET /v2/groups/{openid}/info、昵称走 GET /v2/users/{openid}/info（带缓存），取不到只写渠道'),
  turnErrorSilentPattern: Schema.string().default('').description('turnErrorMode=regex 时的匹配式(不区分大小写, 匹配 code+message)。例: 400|10013|INVALID_REQUEST|内容违规。留空=不拦截'),
      turnErrorModeByScope: Schema.object({ group: Schema.string().default(''), c2c: Schema.string().default('') }).description('按渠道覆盖回合异常策略(issue #77): { group: silent, c2c: notify }；空串=不覆盖'),
      toolErrorMode: Schema.union(['notify', 'friendly', 'silent', 'regex']).default('notify').description('工具报错时发什么(issue #77): notify=照常发原文 / friendly=一句人话 / silent=不发 / regex=按下面正则拦截'),
      toolErrorSilentPattern: Schema.string().default('').description('toolErrorMode=regex 时的匹配式(不区分大小写, 匹配渲染后的 ❌ 文本)。例: TOOL_TIMEOUT|执行失败。留空=不拦截'),
      toolErrorModeByScope: Schema.object({ group: Schema.string().default(''), c2c: Schema.string().default('') }).description('按渠道覆盖工具报错策略(issue #77): 群聊 silent + 私聊 notify 是常见组合；空串=不覆盖'),
      outboundLastCtxFallback: Schema.boolean().default(false).description('出站扩展未指定 target 时是否回落到最近活跃会话(issue #78, 默认关=拒发)。开启=旧行为, 多会话并发会串台'),
  imageOffload: Schema.boolean().default(true).description('历史图片不重发(默认开): 每轮只把「本插件聚合出来的图」在历史里换成文字占位, 其余图片一律不动 —— 避免同一张图每轮重传、越聊越慢'),
  imagePathSurface: Schema.boolean().default(false).description('把已进上下文的图片链接换成本地路径(默认关, 2026-11-26): 图是后台下的, 组装时可能还没下完 → 上下文里留的是 QQ 临时长链接; 开=每回合开始前把尾部消息里能命中的 URL 改成本地路径(surfaceOp replace)。只动尾部几条, 不动历史深处'),
  visibility: Schema.object({
    tools: Schema.object({
      classes: Schema.object({
        group: Schema.boolean().default(true).description('群治理类工具可见(10 个: 入群申请/审批/禁言/撤回/群消息搜索/踢人等)。纯私聊用户可关'),
        cross: Schema.boolean().default(true).description('跨会话投递类工具可见(5 个: 会话列表/唤醒/群发/目标分组/查人)。私聊用户也可能需要, 建议保留'),
        memo: Schema.boolean().default(true).description('人物记忆类工具可见(people_memo)'),
        base: Schema.boolean().default(true).description('基础类工具可见(16 个: 媒体/表情包/会话控制/定时)'),
      }).description('按类开关(默认值); 单项例外见 overrides'),
      overrides: Schema.dict(Schema.boolean()).default({}).description('单项例外: {"group_kick": false} 表示该工具单独隐藏, 优先级高于类开关'),
    }).description('内置工具的可见性(issue #94): 关掉的工具**不会注册**, AI 完全看不见, 其 schema 也不再占 context'),
    dock: Schema.object({
      classes: Schema.object({
        group: Schema.boolean().default(true).description('悬浮球里「群组管理 / 入群审批 / 锤子」这三个标签是否显示'),
        cross: Schema.boolean().default(true).description('悬浮球里「群发」标签是否显示'),
        base: Schema.boolean().default(true).description('悬浮球里「聊天 / 出站 / 单会话设置」标签是否显示'),
      }).description('按类开关; 注意悬浮球本身**不会消失**, 只是隐藏里面的标签'),
      overrides: Schema.dict(Schema.boolean()).default({}).description('单项例外: {"mute": false} 表示单独隐藏「锤子」标签'),
    }).description('悬浮球标签可见性。**自定义扩展的标签永远显示**, 不受这里控制'),
  }).description('工具与界面可见性(issue #94, 2026-11-26): 只用私聊的用户可以关掉群相关工具和 dock 标签, 不用再手改 dist'),
  selfDisclosureHint: Schema.boolean().default(true).description('是否注入「小传提醒」(她主动问要不要把这个人记下来)。关掉=消息末尾不再追加那段提示'),

  imageAggregate: Schema.object({
    enabled: Schema.boolean().default(false).description('图片聚合(默认关): 把连续收到的几张图竖向拼成一张长图, 随唤醒消息一起进上下文(只对支持读图的模型生效)'),
    max: Schema.number().default(4).description('聚合数量上限 1~8(默认 4): 环形缓冲, 最新的排最下面, 最旧的排最上面; 已聚合过的图不再重复聚合'),
  }).description('图片聚合(issue #40): 多图 → 一张长图, 省 token 又让 AI 一次看全'),
  messageReference: Schema.boolean().default(true).description('引用消息(默认开): 入站消息带短消息号 + 引用消息附原文 + 注入引用指令; 出站支持 [rf:短号] 标签引用对方消息'),
  localModel: localModelSchema,
  groupPrompt: Schema.string().default(DEFAULT_GROUP_PROMPT).description('群聊常驻守则(默认含表情包礼仪;可清空关闭)'),
  schedule: scheduleSchema,
  enableApprovals: Schema.boolean().default(false).description('QQ 远程审批: dsh 权限申请发到 QQ, 用 /approve CODE 放行(保存后对新请求生效)'),
  extMetaTool: Schema.boolean().default(true).description('扩展工具按需取用(默认开): 全局只挂一个 gain_qq_tools 元工具, 非 QQ 会话需要时自己领取(省 token); 关掉=所有 expose:all 扩展工具全量全局注册(老行为)'),
  approvalTimeoutMs: Schema.number().default(120000).description('QQ 权限申请等待时长(ms), 超时自动拒绝'),
  outboundMode: Schema.union(['adaptive', 'detail', 'active', 'passive', 'silent', 'nothink']).default('adaptive').description('出站模式: 适配主动(默认)=收到新消息后前5次带msg_id被动回复, 超出/无新消息自动转主动(保连发); 详细主动=与适配主动相同 + 额外把工具调用/工具结果也推到QQ(看进度用, 会更啰嗦); 被动=全程带回复id(连发受QQ上限); 完全不出站=思考但不发(静默); 完全不思考=QQ入站不唤醒LLM(仅记录, 仅设置页可配)'),
  webTurnSilent: Schema.boolean().default(false).description('web 回合静默(出站模式的附加开关): 勾上后, 在 DSH 界面里发起的回合其正文块不发到 QQ(留在 DSH); 该回合中途 QQ 有人插话则从此全部放行; 图片/文件/工具调用不受影响'),
  archiveOnNewSession: Schema.boolean().default(true).description('开新档自动归档旧会话(默认开): /new、/bot-new、换模型 fork 出新档时, 把被取代的旧会话写进宿主「已归档」集合, 侧边栏不再堆僵尸档; 旧档仍可被 QQ 消息拉回'),
  sessionIdleTimeoutMin: Schema.number().min(0).max(1440).description('会话空闲多少**分钟**后回收(0=永不回收, 默认30); 面板可改, 优先于 sessionIdleTimeout(毫秒)'),
  toolSlim: Schema.object({
    enabled: Schema.boolean().default(false).description('精简 DSH 内置工具提示词与指导段（仅对新开 QQ 会话生效，不打穿老会话缓存）'),
    tone: Schema.union([
      Schema.const('minimal').description('极简电报（零情绪 / 最省 token / 技术群推荐）'),
      Schema.const('cute').description('元气软萌（轻快亲昵 / 软萌底妆）'),
      Schema.const('tsundere').description('真·傲娇（嘴硬心软 / 暗自把关）'),
      Schema.const('butler').description('优雅执事（温文体贴 / 管家托底）'),
      Schema.const('lazy').description('慵懒摆烂（慢悠悠怕麻烦 / 摸鱼猫系）'),
      Schema.const('queen').description('高冷御姐（干脆果决 / 女王掌控）'),
    ]).default('minimal').description('基础工具提示词的语气风格'),
    toneScope: Schema.union([
      Schema.const('guidance').description('仅工具指导与底色分性格，参数说明保持极简中性（推荐）'),
      Schema.const('full').description('工具说明、参数说明与指导段全套分性格（强防人设漂移）'),
    ]).default('guidance').description('性格语气的作用范围'),
    injectBaseTone: Schema.boolean().default(true).description('注入一段简短的性格底色提示（非极简档生效，不写死口癖）'),
  }).default({ enabled: false, tone: 'minimal', toneScope: 'guidance', injectBaseTone: true }).description('工具提示词精简 + 分性格基础提示词（需求 A · 仅新开 QQ 会话生效）'),
  botplayEvents: Schema.array(botplayEventSchema).default(DEMO_BOTPLAY_EVENTS as never).description('botplay 互动事件(dock🎮装配器编辑, 保存即热更; /botplay 触发发卡)'),
});

export interface ImQQBotConfig {
  /** 通道传输模式：缺省 'qq'（自研 QQ SDK），'official-im' 表示由官方 DSH IM 连接器（如飞书）承载的一等账号 */
  transport?: 'qq' | 'official-im';
  /** 通道平台标识：缺省 'qq'（自研 QQ SDK），官方 IM 实例设为 'lark' 等 */
  platform?: string;
  /** transport='official-im' 时认领的官方机器人 satoriId（如 'lark:cli_xxx' / 'telegram:123456789'） */
  officialSatoriId?: string;
  /** transport='official-im' 时官方机器人显示名（如 '肥鱼'） */
  officialLabel?: string;
  /**
   * 由本插件按需托管的官方 Telegram 适配器配置（零 Fork 复用 `@deepseek-ai/cordis-plugin-im-adapter-telegram`
   * 与 `@deepseek-ai/dsh-im-telegram-store`，支持单实例 HTTP CONNECT / SOCKS5 代理）。
   */
  telegramHost?: {
    enabled?: boolean;
    mode?: 'bot-api' | 'mtproto';
    botToken?: string;
    apiId?: number | string;
    apiHash?: string;
    proxy?: string;
    richMessages?: 'auto' | 'on' | 'off';
    linkPreview?: boolean;
    testMode?: boolean;
  };
  /** 要通过官方 DSH IM 栈（dsh-im / dsh-im-connector）认领的机器人 satoriId 列表（如 ['lark:cli_xxx']；也可设环境变量 DSH_QQBOT_CLAIM_IM） */
  officialImClaims?: string[];
  /** 当被认领的官方机器人处于「仅主人」受限模式时，是否自动向 ctx.im.sources 补挂无 dispatch 补充准入规则（默认 false） */
  officialImProvideSource?: boolean;
  /** QQ Bot AppID */
  appId: string;
  /** QQ Bot AppSecret */
  appSecret: string;
  /** dsh LLM 提供商名称 */
  provider?: string;
  /** 模型名称 */
  model?: string;
  /** Agent preset id */
  preset?: string;
  /** Agent 工作目录（缺省回落到进程 cwd） */
  cwd?: string;
  /** 插件数据根目录(可选): 表情包/.qqbot/扩展等数据统一挂其下, 不混进 cwd; 缺省=用 cwd(向后兼容)。设 cwd 下子目录(如 cwd/dshqqbot)即可把插件数据与工作区其他文件分开 */
  dataRoot?: string;
  /** Web 设置命名空间(多账号时每个实例唯一, 默认 im-qqbot; 同进程多实例必须互不相同) */
  settingsNs?: string;
  /** 是否启用群消息 @mention 门控 */
  requireMention: boolean;
  /** 群聊常驻守则(默认=表情包礼仪, 通道级注入; 空=关闭) */
  groupPrompt?: string;
  /** 私聊额外 system prompt */
  directPrompt?: string;
  /** 单条消息最大长度（QQ 限制约 5000 字符） */
  textChunkLimit: number;
  /**
   * 私聊（c2c）出站时，在首行插一张**机器人自己的头像**（markdown 图片，50px）。
   * 2026-10-30 主人要求：官方机器人私聊里没有头像，群里才有，所以私聊里用正文首行补一个。
   * 默认**关**。
   */
  c2cShowBotAvatar?: boolean;
  /** 是否启用流式输出（群聊始终不启用） */
  streaming: boolean;
  /** 私聊思考/调用工具超 1.5s 时推送「对方正在输入…」(msg_type=6，默认 true) */
  c2cTypingNotify?: boolean;
  /** 每日定时任务宽限补发窗口（分钟，默认 30；0=仅准点触发，不跨午夜） */
  schedulerCatchUpMin?: number;
  /** 开发者为群主/管理员的群 openid 白名单（填写 '*' 表示全部群）；命中的群放宽同一 msg_id 被动回复上限至 48 条（官方 50 条） */
  highPassiveQuotaGroups?: string[];
  /** 每会话最大闲置时长(ms)，超时自动回收 */
  sessionIdleTimeout: number;
  /**
   * 开新档时自动归档旧会话（默认开）。
   *
   * `/new`、`/bot-new`、换模型 fork 出新档时，把被取代的旧会话写进宿主的
   * `archivedSessionIds`，侧边栏不再堆一串僵尸档；旧档仍可被 QQ 消息拉回可见
   * （`unarchiveSession` 那条腿完全不动）。关掉就恢复原行为。
   */
  archiveOnNewSession: boolean;
  sessionIdleTimeoutMin?: number;
  /** 并发队列最大长度 */
  maxQueue: number;
  /** 处理超时(ms)，超时中断当前 LLM 调用 */
  processingTimeoutMs: number;
  /** 无上下文模式: 每轮不继承历史(只带「@ 之前 N 条群消息」+ 系统规则), 大幅省 token */
  contextlessMode?: boolean;
  /** 无上下文模式下携带的「@ 之前」群消息条数(0=完全不带) */
  contextlessWindow?: number;

  /**
   * 无上下文模式·智能判断(2026-10-01): **与 contextlessWindow 互斥**。
   * 开启后不按固定条数，而是让 AI 自己判断话题是否结束，自主调用
   * context_compact（压缩、保留最近几条）/ context_drop（丢弃全部历史），
   * 只留下它自己写的备忘（存独立文件，压缩碰不到）。
   */
  contextlessSmart?: boolean;

  /** 备忘条数上限（超出自动丢最旧 —— 主人要求：不要无限增加） */
  contextMemoMaxItems?: number;
  /** 群历史缓冲条数 */
  historyLimit: number;
  /** 访问控制 */
  access: AccessControlConfig;
  /** 回复调度(冷却) */
  behavior: BehaviorConfig;
  /** 表情包图库 */
  sticker: StickerConfig;
  /** 条件注入规则 */
  injectRules: InjectRuleConfig[];
  /** 图片消息是否自动追加「看图」内置提示(默认 true)。关掉=不再注入「请把 URL 传给识图工具」那条
   *  —— 模型自己就能读图时可以关它。 */
  imageHint?: boolean;
  /** 出站清洗：行首时间头（issue #72，默认 true）。开=剔掉模型从入站时间头学来的 `[YYYY-MM-DD …HH:MM]` / `[HH:MM]` */
  stripTimeHead?: boolean;
  /** 出站清洗：`【表情: XX】` 占位符（issue #72，默认 true）。官方 API 发不了 face，模型会照抄这段可读文本 */
  stripFacePlaceholder?: boolean;
  /** 回合异常时往群里发什么（issue #73，默认 notify）：notify=原文 / friendly=一句人话 / silent=不发 / regex=按下面正则拦截 */
  turnErrorMode?: 'notify' | 'friendly' | 'silent' | 'regex';
  /** `turnErrorMode: 'regex'` 的匹配式（不区分大小写，匹配 code+message）。留空=不拦截 */
  turnErrorSilentPattern?: string;
  /** 按渠道覆盖回合异常策略（issue #77）：`{ group: 'silent', c2c: 'notify' }`；空串=不覆盖 */
  turnErrorModeByScope?: { group?: string; c2c?: string };
  /** 工具报错策略（issue #77，默认 notify）：notify=原文 / friendly=一句人话 / silent=不发 / regex=按下面正则拦截 */
  toolErrorMode?: 'notify' | 'friendly' | 'silent' | 'regex';
  /** `toolErrorMode: 'regex'` 的匹配式（不区分大小写，匹配渲染后的 ❌ 文本）。留空=不拦截 */
  toolErrorSilentPattern?: string;
  /** 按渠道覆盖工具报错策略（issue #77）：`{ group: 'silent', c2c: 'notify' }`；空串=不覆盖 */
  toolErrorModeByScope?: { group?: string; c2c?: string };
  /**
   * 扩展调 `send()` **没给 target** 时，是否回落到"最近一次出站的会话"（issue #78，默认 **false**）。
   *
   * 旧行为是回落 ⇒ 多会话并发下会串台（实测：私聊任务的思考草稿发进了无关的群）。
   * 业界（Slack/Telegram/Discord）都是"没有 channel 就拒发"。要兼容旧扩展再打开。
   */
  outboundLastCtxFallback?: boolean;
  /**
   * 数学公式 / 彩色字提示（默认 false，2026-11-20 主人要）。
   *
   * 勾上后往系统提示词里注入一段提醒：QQ 支持 LaTeX，可以输出 `$…$`（行内）或 `$$…$$`（独占行居中），
   * 用 `\textcolor{#hex}{…}` 上色。
   *
   * ⚠️ 前提：客户端要支持（新版 QQ 可以；旧版会显示成源码）。所以默认关。
   */
  latexHint?: boolean;
  /**
   * 会话类型标注（issue #79，默认 **true**）。
   *
   * 私聊与群聊的注入格式几乎同构，模型会靠猜（实测把私聊判成群聊）。
   * 开启后，每个会话**第一次**给模型注入一条独立的事件（`source.kind = 'qqbot:session-kind'`）：
   *   `[当前会话] 渠道=QQ 群聊 · 群名「xxx」` / `渠道=QQ 私聊 · 对方「xxx」`
   * 群名走官方 `GET /v2/groups/{openid}/info`、昵称走 `GET /v2/users/{openid}/info`（都带缓存）；
   * 取不到就只写渠道，不编名字。
   */
  sessionKindHint?: boolean;
  /** 历史图片不重发(默认开): 只把**本插件聚合出来**的图片在历史里换成文字占位, 别的图一律不动 */
  imageOffload?: boolean;
  /**
   * 把**已进上下文**的 QQ 图片 URL 换成本地路径（2026-11-26，默认关）。
   *
   * 图片是后台下载的，消息组装时可能还没下完 → 上下文里留的是 QQ 临时长链接。
   * 开启后每次 pre-step 用 `surfaceOp: { op:'replace', start, end }` 把**尾部消息**
   * （上一回合结束之后、下一回合开始之前那几条）里能命中的 URL 改成本地路径。
   * 只处理尾部：历史深处的旧链接多半已被 offload 压成文字占位，改它们只会堆事件。
   */
  imagePathSurface?: boolean;
  /**
   * 是否在消息末尾注入「小传提醒」（2026-11-26，issue #94）。
   * 那段提示是让她主动问「要不要记一下这个人」。关掉 = 不再注入。
   * 注意它属于**行为**开关，放「设置」页，不跟工具可见性放一起。
   */
  selfDisclosureHint?: boolean;
  /**
   * 工具与界面的可见性（2026-11-26，issue #94）。
   *
   * 解决的问题：只用私聊的用户没有群、不做群管理，但 32 个内置工具和 7 个 dock 标签
   * 无条件全部生效 —— 群工具的 describe 每轮都占 context，dock 里还挂着用不上的标签。
   * 以前只能每次升级手动改打包后的 dist。
   *
   * 规则：`overrides[name]` ＞ `classes[类]` ＞ 默认 true。
   * 默认全开 ⇒ 未配置的用户行为与旧版**逐字一致**。
   */
  visibility?: VisibilityConfig;
  /** 图片聚合(issue #40): 连续收到的几张图拼成一张长图, 随唤醒消息一起进上下文。仅对**声明 image 输入**的模型生效 */
  imageAggregate?: {
    /** 总开关(默认关) */
    enabled?: boolean;
    /** 聚合数量上限(1~8, 默认 4) */
    max?: number;
  };
  /** 引用消息总开关(默认 true): 开=入站消息带短消息号(台账索引) + 引用消息附原文 + 注入引用指令, 出站支持 [rf:短号] 标签 */
  messageReference?: boolean;
  /** 本地小模型(省 token): 开=本地先筛(价值评分/语义搜索), 模型缺失自动关闭 */
  localModel?: {
    enabled?: boolean;
    /**
     * **附件唤醒开关**（2026-09-15 主人定）：按附件类型决定"是否无视分数直接唤醒"。
     *
     * 起因：主人问「视频和文件不算是图片，为什么也默认唤醒了？」——
     *   原来收集"图片 URL"时不区分格式（只要是 QQ 多媒体链接就收），视频/文件跟着"带图一律不拦"沾了光。
     *
     * `true` = 该类附件无视分数直接唤醒；`false`/缺省 = 走正常评分。
     *   · `image` 默认 true（群友发图常是给她看的；图片本来也没文字可评）
     *   · `video`/`voice`/`file` 默认 false（视频/文件没文字就没分；语音有转录文字就用文字评）
     * ⚠️ 无分数时（纯附件）：**只有该类允许放行才唤醒** —— 否则"取消勾选"等于没勾。
     */
    attachmentPassthrough?: {
      image?: boolean;
      video?: boolean;
      voice?: boolean;
      file?: boolean;
    };
    /** 模型目录(留空=默认 {DSH_HOME|~/.dsh}/models/bge-small-zh) */
    modelDir?: string;
    /** 价值评分模式(账号默认): off=不评分 / log=只记录 / block=低分不唤醒 */
    valueGate?: 'off' | 'log' | 'block';
    /** 价值评分门槛(0~1) */
    valueMinScore?: number;
    /** 单会话覆盖: key = "group:<群openid>" / "c2c:<私聊openid>" */
    /** 兜底: 小模型不可用时改用纯程序(字符 n-gram)算向量(安卓等无 ONNX 环境仍可用) */
    lexicalFallback?: boolean;
    overrides?: Record<string, { enabled?: boolean; valueGate?: 'off' | 'log' | 'block'; valueMinScore?: number }>;
  };
  /** 定时唤醒任务(M3) */
  schedule: ScheduleConfig;
  /** QQ 群管理(入群审批/禁言等; 需机器人=群管理员) */
  groupAdmin: GroupAdminConfig;
  /** 是否展示工具调用成功结果（工具错误始终展示） */
  showToolResults: boolean;
  /**
   * 交付文件直发（present → deliverables/presented，2026-10-27 加）。
   *   · maxFiles: 单轮最多投递几个文件，超出部分只提示不发（默认 4）
   * 宿主自带 present 工具时，模型声明交付物后插件在轮末自动把文件发到当前会话。
   */
  sendFile?: {
    /** 单轮最多投递几个文件（默认 4） */
    maxFiles?: number;
  };
  /** 调试模式 */
  debug: boolean;
  /**
   * 诊断日志落盘总开关（2026-10-06 加；**默认关**）。
   * 开了才写 `{DSH_HOME|~/.dsh}/<名字>.log`（单文件 2MB 自动轮转、只留 1 份旧档）；
   * 关着时所有诊断写入**零 I/O**。也可用环境变量 `DSH_QQBOT_DIAG=1` 临时打开。
   */
  diagLog: boolean;
  /** 通过 QQ 接收并处理 dsh 的一次性权限申请(远程审批; 思路来源见 features/qq-approval.ts 头注) */
  enableApprovals: boolean;
  /** 扩展工具按需取用（见 extMetaTool 说明） */
  extMetaTool: boolean;
  /** QQ 权限申请等待时长(ms), 超时自动拒绝 */
  approvalTimeoutMs: number;
  /** QQ 远程提问(ask_user_question → QQ 按钮卡片), 默认开; false=交回 Web UI */
  enableUserQuestions?: boolean;
  /**
   * 提问卡片工作方式(2026-10-07 主人定, 默认 async):
   *   'async'    = 后台提问: 卡片发出即把"占位答案"交回宿主, 她的回合**不被卡住** —— 可以继续和群友聊天/干活;
   *                对方答完后, 答案当作一条"回执消息"投递回会话(她忙 → 插进当前回合; 空闲 → 唤醒她处理);
   *   'blocking' = 旧行为: 工具挂起等对方作答(或超时)才继续 —— 期间她动不了。
   */
  questionsMode?: 'async' | 'blocking';
  /**
   * 宿主 intent 特殊提问（如 CUA 电脑操作授权审批、plan-review 方案评审）的处理方式(2026-12-15, 默认 blocking):
   *   'blocking'     = 强制阻塞等人工确认（忽略 questionsMode='async'，绝不回占位答案导致 CUA 被判 denied）
   *   'auto-session' = 仅对 approval 授权题且由主人本人实时发起的回合自动放行「本会话允许」；群友/后台唤醒或 plan-review 仍降级为 blocking
   *   'web-only'     = 不在 QQ 截胡，直接交还宿主原生 Web 弹窗
   */
  intentQuestionsMode?: 'blocking' | 'auto-session' | 'web-only';
  /** 出站模式: adaptive=适配主动(默认) / detail=详细主动(adaptive + 工具调用/结果推送) / active=旧全主动(兼容) / passive=全被动回复 / silent=完全不出站 / nothink=完全不思考(仅设置页可配) */
  outboundMode?: 'adaptive' | 'active' | 'passive' | 'detail' | 'silent' | 'nothink';
  /**
   * web 回合静默（2026-11-05 主人定，出站模式的附加勾选）：
   * 在 DSH 的 web/桌面界面里发起的回合，**正文块不发到 QQ**；
   * 该回合中途 QQ 有人插话 ⇒ 从此全部放行；图片/文件/工具调用不受影响。
   */
  webTurnSilent?: boolean;
  /**
   * 启动预热已知 QQ 会话（2026-11-05，issue #39 问题 1；默认 **true**）。
   *
   * 背景：扩展工具从 1.11.13 起按 agent 作用域注册，触发点都要求"有回合"，
   * 冷启动后空闲会话从来没注册过 ⇒ 工具清单里没有它们，必须等一条入站消息。
   * 打开本项后，网关起来时会主动把已知会话建出来并注册一遍（不开回合）。
   */
  warmSessionsOnStart?: boolean;
  /** 预热上限（默认 12）：每个预热都会真的创建一个 agent，避免几十个群拖慢启动 */
  warmMaxSessions?: number;
  /**
   * 需求 A 正式版：工具提示词精简 + 分性格基础提示词（默认关）。
   * 只对**新开** QQ 会话生效（建档持久化锁定）；老会话保持原版，不打穿它的 KV 前缀缓存。
   */
  toolSlim?: {
    enabled: boolean;
    tone: 'minimal' | 'cute' | 'tsundere' | 'butler' | 'lazy' | 'queen';
    toneScope: 'guidance' | 'full';
    injectBaseTone: boolean;
  };
  /** botplay 互动事件列表(运行时 live, 与 settings 同源) */
  botplayEvents: BotplayEventConfig[];
  /**
   * 官方 IM 表情回应快捷中断手势（默认 false，仅主人生效）：
   * 开启后，主人在机器人当前活跃回合的消息上添加 ❌ / 🛑 / CROSSMARK 表情回应时，立即中断当前生成。
   */
  reactionStopGesture?: boolean;
}

const ConfigSchemaRaw: Schema<ImQQBotConfig> = Schema.object({
  appId: Schema.string().default('').description('QQ Bot AppID'),
  appSecret: Schema.string().default('').description('QQ Bot AppSecret'),
  provider: Schema.string().description('LLM provider name'),
  model: Schema.string().description('Model name'),
  preset: Schema.string().description('Agent preset id'),
  // ⚠️ 2026-10-02 修 issue #7：手机/POSIX 下反斜杠相对路径会让会话创建必失败 ⇒ 统一走规范化
  cwd: Schema.string().description('Agent working directory'),
  dataRoot: Schema.string().description('插件数据根目录(可选; 缺省=cwd): 表情包/.qqbot/.qqbot-extensions 统一挂其下, 与工作区其他文件分离'),
  settingsNs: Schema.string().description('Web 设置命名空间(多账号时每实例唯一, 默认 im-qqbot)'),
  requireMention: Schema.boolean().default(true).description('群聊是否需要@bot触发'),
  groupPrompt: Schema.string().default(DEFAULT_GROUP_PROMPT).description('群聊常驻守则(默认表情包礼仪, 可清空关闭)'),
  directPrompt: Schema.string().description('私聊额外system prompt'),
  textChunkLimit: Schema.number().default(4500).description('单条消息最大字符数'),
  c2cShowBotAvatar: Schema.boolean().default(false).description('私聊出站首行显示机器人头像（官方私聊没有头像，群里才有；默认关）'),
  // ★ 2026-12-10（主人定）：**默认 false** —— 4.1 复活 v2+ 私聊流式之前，
  //   老用户实际上从来没吃到过流式（v2+ 不发 `assistant/chunk`，buffer 永远空）。
  //   默认 false = 升级后行为不变；想要的用户在面板里显式打开。
  streaming: Schema.boolean().default(false).description('是否启用私聊流式输出（默认关；群聊始终不启用）'),
  c2cTypingNotify: Schema.boolean().default(true).description('私聊显示「对方正在输入…」（msg_type=6，默认开）'),
  schedulerCatchUpMin: Schema.number().min(0).max(720).default(30).description('每日定时任务宽限补发窗口（分钟，默认 30；0=仅准点触发，不跨午夜）'),
  highPassiveQuotaGroups: Schema.array(Schema.string()).default([]).description('开发者为群主/管理员的高配额群 group_openid 列表（填 * 表示全部群；命中的群同一 msg_id 被动上限放宽至 48 条）'),
  sessionIdleTimeout: Schema.number().default(30 * 60 * 1000).description('会话闲置超时(ms)'),
  archiveOnNewSession: Schema.boolean().default(true).description('开新档自动归档旧会话(默认开): /new、/bot-new、换模型 fork 出新档时, 把被取代的旧会话写进宿主「已归档」集合, 侧边栏不再堆僵尸档; 旧档仍可被 QQ 消息拉回'),
  sessionIdleTimeoutMin: Schema.number().min(0).max(1440).description('会话空闲多少**分钟**后回收(0=永不回收, 默认30); 面板可改, 优先于 sessionIdleTimeout(毫秒)'),
  maxQueue: Schema.number().default(20).description('并发队列最大长度'),
  processingTimeoutMs: Schema.number().default(120000).description('处理超时(ms)'),
  historyLimit: Schema.number().default(10).description('群历史缓冲条数'),
  contextlessMode: Schema.boolean().default(false).description('无上下文模式: 每轮不继承历史(只带「@ 之前 N 条群消息」+ 系统规则)'),
  contextlessWindow: Schema.number().default(5).description('无上下文模式下携带的「@ 之前」群消息条数(0=完全不带)'),
  contextlessSmart: Schema.boolean().default(false)
    .description('无上下文模式·智能判断(与 contextlessWindow 互斥): 让 AI 自己判断话题并自主压缩/丢弃上下文，只留它自己的备忘'),
  contextMemoMaxItems: Schema.number().default(20).description('备忘条数上限(超出自动丢最旧)'),
  access: Schema.object({
    c2cMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('C2C访问模式'),
    c2cAllow: Schema.array(Schema.string()).default([]).description('C2C白名单'),
    groupMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('群聊访问模式'),
    groupAllow: Schema.array(Schema.string()).default([]).description('群聊白名单'),
  }).default({
    c2cMode: 'open',
    c2cAllow: [],
    groupMode: 'open',
    groupAllow: [],
  }).description('访问控制'),
  behavior: behaviorSchema,
  sticker: Schema.object({
    collectEnabled: Schema.boolean().default(true).description('自动下载群图到候选区(只存本地; ⚠️ 这是"采集"不等于"收藏" —— 收藏指打标/挑进正式库)'),
    dataDir: Schema.string().default('').description('图库数据根目录(默认 {agent cwd}/表情包)'),
    gates: stickerGatesSchema,
    autoTagEnabled: Schema.boolean().default(false).description('新图后台自动识图打标(耗视觉额度,默认关;开需可用视觉CLI)'),
    visionCli: Schema.string().default('').description('视觉CLI命令模板(含{img}占位), 空=自动探测本机视觉CLI'),
    fullDownload: Schema.boolean().default(true).description('一条消息里的图全部下载入库(默认开, 2026-11-26): 原来每条只收前 3 张, 开=全部入队后台慢慢下, 回合开始前(pre-step)把已下完的换成局部路径; 关=老行为'),
  }).default({
    collectEnabled: true,
    dataDir: '',
    gates: {
      enabled: false,
      perTurnMax: 0,
      perWindowSec: 600,
      maxPerWindow: 0,
      dailyBudgetPerGroup: 0,
      dupTTLHours: 0,
      activityWindowSec: 3600,
      activityMinMsgs: 0,
      bannedGroups: [],
      libRoots: [],
    },
    autoTagEnabled: false,
    visionCli: '',
    fullDownload: true,
  }).description('表情包图库'),
  injectRules: Schema.array(injectRuleItemSchema).default([]).description('条件注入规则:消息含图片/链接/自定义文本时自动插入系统提示'),
  imageHint: Schema.boolean().default(true).description('图片消息自动追加「看图」内置提示(默认开; 关掉=不再注入那条「把 URL 传给识图工具」)'),
  stripTimeHead: Schema.boolean().default(false).description('出站洗掉行首时间头(默认开, issue #72): 入站给每回合首条盖了 [YYYY-MM-DD 周四 HH:MM], 模型会内化并在回复里自己披一个; 开=发送前剔除(正则含 HH:MM 才删, 正常引用不误伤)'),
  stripFacePlaceholder: Schema.boolean().default(false).description('出站洗掉「【表情: XX】」占位符(默认开, issue #72): 官方 API 发不了 face, 入站只能转写成可读文本, 模型会照抄成裸文字'),
  turnErrorMode: Schema.union(['notify', 'friendly', 'silent', 'regex']).default('notify').description('回合异常时往群里发什么(issue #73): notify=照常发原文 / friendly=发一句人话(细节只进日志) / silent=完全不发 / regex=按 turnErrorSilentPattern 拦截, 命中的静默、其余照常'),
  latexHint: Schema.boolean().default(false).description('数学公式提示(默认关, 2026-11-20): 勾上后系统提示词里提醒模型「QQ 支持 LaTeX」, 可输出 $…$ 行内公式 / $$…$$ 居中公式 / \\textcolor{#hex}{…} 彩色字。⚠️ 只在支持 LaTeX 的客户端生效, 旧版 QQ 会显示成源码'),
      sessionKindHint: Schema.boolean().default(true).description('会话类型标注(issue #79, 默认开): 每个会话首次注入一条「渠道=QQ 群聊/私聊 + 群名或对方昵称」。群名走 GET /v2/groups/{openid}/info、昵称走 GET /v2/users/{openid}/info（带缓存），取不到只写渠道'),
  turnErrorSilentPattern: Schema.string().default('').description('turnErrorMode=regex 时的匹配式(不区分大小写, 匹配 code+message)。例: 400|10013|INVALID_REQUEST|内容违规。留空=不拦截'),
      turnErrorModeByScope: Schema.object({ group: Schema.string().default(''), c2c: Schema.string().default('') }).description('按渠道覆盖回合异常策略(issue #77): { group: silent, c2c: notify }；空串=不覆盖'),
      toolErrorMode: Schema.union(['notify', 'friendly', 'silent', 'regex']).default('notify').description('工具报错时发什么(issue #77): notify=照常发原文 / friendly=一句人话 / silent=不发 / regex=按下面正则拦截'),
      toolErrorSilentPattern: Schema.string().default('').description('toolErrorMode=regex 时的匹配式(不区分大小写, 匹配渲染后的 ❌ 文本)。例: TOOL_TIMEOUT|执行失败。留空=不拦截'),
      toolErrorModeByScope: Schema.object({ group: Schema.string().default(''), c2c: Schema.string().default('') }).description('按渠道覆盖工具报错策略(issue #77): 群聊 silent + 私聊 notify 是常见组合；空串=不覆盖'),
      outboundLastCtxFallback: Schema.boolean().default(false).description('出站扩展未指定 target 时是否回落到最近活跃会话(issue #78, 默认关=拒发)。开启=旧行为, 多会话并发会串台'),
  imageOffload: Schema.boolean().default(true).description('历史图片不重发(默认开): 每轮只把「本插件聚合出来的图」在历史里换成文字占位, 其余图片一律不动 —— 避免同一张图每轮重传、越聊越慢'),
  imagePathSurface: Schema.boolean().default(false).description('把已进上下文的图片链接换成本地路径(默认关, 2026-11-26): 图是后台下的, 组装时可能还没下完 → 上下文里留的是 QQ 临时长链接; 开=每回合开始前把尾部消息里能命中的 URL 改成本地路径(surfaceOp replace)。只动尾部几条, 不动历史深处'),
  visibility: Schema.object({
    tools: Schema.object({
      classes: Schema.object({
        group: Schema.boolean().default(true).description('群治理类工具可见(10 个: 入群申请/审批/禁言/撤回/群消息搜索/踢人等)。纯私聊用户可关'),
        cross: Schema.boolean().default(true).description('跨会话投递类工具可见(5 个: 会话列表/唤醒/群发/目标分组/查人)。私聊用户也可能需要, 建议保留'),
        memo: Schema.boolean().default(true).description('人物记忆类工具可见(people_memo)'),
        base: Schema.boolean().default(true).description('基础类工具可见(16 个: 媒体/表情包/会话控制/定时)'),
      }).description('按类开关(默认值); 单项例外见 overrides'),
      overrides: Schema.dict(Schema.boolean()).default({}).description('单项例外: {"group_kick": false} 表示该工具单独隐藏, 优先级高于类开关'),
    }).description('内置工具的可见性(issue #94): 关掉的工具**不会注册**, AI 完全看不见, 其 schema 也不再占 context'),
    dock: Schema.object({
      classes: Schema.object({
        group: Schema.boolean().default(true).description('悬浮球里「群组管理 / 入群审批 / 锤子」这三个标签是否显示'),
        cross: Schema.boolean().default(true).description('悬浮球里「群发」标签是否显示'),
        base: Schema.boolean().default(true).description('悬浮球里「聊天 / 出站 / 单会话设置」标签是否显示'),
      }).description('按类开关; 注意悬浮球本身**不会消失**, 只是隐藏里面的标签'),
      overrides: Schema.dict(Schema.boolean()).default({}).description('单项例外: {"mute": false} 表示单独隐藏「锤子」标签'),
    }).description('悬浮球标签可见性。**自定义扩展的标签永远显示**, 不受这里控制'),
  }).description('工具与界面可见性(issue #94, 2026-11-26): 只用私聊的用户可以关掉群相关工具和 dock 标签, 不用再手改 dist'),
  selfDisclosureHint: Schema.boolean().default(true).description('是否注入「小传提醒」(她主动问要不要把这个人记下来)。关掉=消息末尾不再追加那段提示'),
  imageAggregate: Schema.object({
    enabled: Schema.boolean().default(false).description('图片聚合(默认关): 把连续收到的几张图竖向拼成一张长图, 随唤醒消息一起进上下文(只对支持读图的模型生效)'),
    max: Schema.number().default(4).description('聚合数量上限 1~8(默认 4): 环形缓冲, 最新的排最下面, 最旧的排最上面; 已聚合过的图不再重复聚合'),
  }).description('图片聚合(issue #40): 多图 → 一张长图, 省 token 又让 AI 一次看全'),
  messageReference: Schema.boolean().default(true).description('引用消息(默认开): 入站消息带短消息号 + 引用消息附原文 + 注入引用指令; 出站支持 [rf:短号] 标签引用对方消息'),
  localModel: localModelSchema,
  schedule: scheduleSchema,
  groupAdmin: groupAdminSchema,
  showToolResults: Schema.boolean().default(false).description('是否展示工具调用成功结果（工具错误始终展示）'),
  sendFile: Schema.object({
    maxFiles: Schema.number().default(4).description('交付文件直发: 单轮最多投递几个 present 声明的文件(超出只提示不发)'),
  }).description('交付文件直发(2026-10-27): 宿主 present 工具声明的文件在轮末自动发到当前 QQ 会话'),
  debug: Schema.boolean().default(false),
  diagLog: Schema.boolean().default(false).description('诊断日志落盘(默认关): 开=把排查用的诊断日志写进 {DSH_HOME|~/.dsh}/*.log, 单文件 2MB 自动轮转(只留 1 份旧档); 平时别开, 会持续占盘'),
  enableApprovals: Schema.boolean().default(false).description('通过 QQ 接收并处理 dsh 一次性权限申请(远程审批: 发起者用 /approve CODE 放行)'),
  extMetaTool: Schema.boolean().default(true).description('扩展工具按需取用(默认开): 全局只挂一个 gain_qq_tools 元工具, 非 QQ 会话需要时自己领取(省 token); 关掉=所有 expose:all 扩展工具全量全局注册(老行为)'),
  approvalTimeoutMs: Schema.number().default(120000).description('QQ 权限申请超时(ms), 超时自动拒绝'),
  questionsMode: Schema.union(['async', 'blocking']).default('async').description('提问卡片怎么等答案: 后台(async, 默认)=卡片发出后工具立刻返回, 她能继续聊天/干活, 对方答完的答案会自动作为一条回执消息送回来(她忙就插进当前回合、空闲就唤醒她处理); 阻塞(blocking)=旧行为, 工具一直挂到对方作答或超时才继续(期间她动不了)'),
  intentQuestionsMode: Schema.union(['blocking', 'auto-session', 'web-only']).default('blocking').description('宿主特殊提问(如 CUA 电脑操作授权、方案评审)的处理方式: 必须人工确认(blocking, 默认)=强制阻塞发 QQ 授权卡(仅主人可批, 不走后台占位); 默认放行·仅本会话(auto-session)=主人亲自触发的 CUA 授权自动回"本会话允许"(不永久记忆; 群友/后台唤醒或方案评审仍需手批); 仅 Web 端审批(web-only)=交回宿主 Web 弹窗'),
  outboundMode: Schema.union(['adaptive', 'detail', 'active', 'passive', 'silent', 'nothink']).default('adaptive').description('出站模式: 适配主动(默认)=收到新消息后前5次带msg_id被动回复, 超出/无新消息自动转主动(连发不受限); 详细主动=同适配主动 + 额外推送工具调用/工具结果到QQ(看进度, 消息更多); 被动=携带msg_id回复(连发受QQ回复同一消息上限); 完全不出站=思考但不发(静默); 完全不思考=QQ入站不唤醒LLM, 仅记录上下文(仅设置页可配, 防机器人自锁)'),
  webTurnSilent: Schema.boolean().default(false).description('web 回合静默(出站模式的附加开关): 勾上后, 在 DSH 界面里发起的回合其正文块不发到 QQ(留在 DSH); 该回合中途 QQ 有人插话则从此全部放行; 图片/文件/视频/语音与工具调用不受影响'),
  warmSessionsOnStart: Schema.boolean().default(true).description('启动时预热已知 QQ 会话(默认开): 网关起来后主动把已有会话建出来并注册扩展工具, 不用等一条入站消息; 关掉=老行为(必须等消息才恢复工具)'),
  warmMaxSessions: Schema.number().default(12).description('启动预热上限(默认12): 每个预热会真的创建一个 agent, 太多会拖慢启动'),
  botplayEvents: Schema.array(botplayEventSchema).default(DEMO_BOTPLAY_EVENTS as never).description('botplay 互动事件(装配器编辑; /botplay 触发发卡)'),
  transport: Schema.union(['qq', 'official-im']).default('qq').description('通道传输模式（qq=自研 QQ SDK；official-im=官方 DSH IM 连接器一等账号）'),
  platform: Schema.string().description('通道平台标识（缺省 qq，官方 IM 实例为 lark 等）'),
  officialSatoriId: Schema.string().description('transport=official-im 时绑定的官方机器人 satoriId（如 lark:cli_xxx 或 telegram:123456789）'),
  officialLabel: Schema.string().description('transport=official-im 时的官方机器人名称（展示用）'),
  telegramHost: Schema.object({
    enabled: Schema.boolean().default(false),
    mode: Schema.union(['bot-api', 'mtproto']).default('bot-api'),
    botToken: Schema.string(),
    apiId: Schema.union([Schema.number(), Schema.string()]),
    apiHash: Schema.string(),
    proxy: Schema.string(),
    richMessages: Schema.union(['auto', 'on', 'off']).default('auto'),
    linkPreview: Schema.boolean().default(false),
    testMode: Schema.boolean().default(false),
  }).description('单实例 Telegram 适配器托管配置（支持 Bot API 免 api_id 与官方 MTProto 双模式及 HTTP/SOCKS5 代理）'),
  officialImClaims: Schema.array(Schema.string()).default([]).description('通过官方 DSH IM 栈认领的机器人 satoriId 列表（如 lark:cli_xxx；默认空=关闭）'),
  officialImProvideSource: Schema.boolean().default(false).description('被认领的官方机器人处于受限模式时，是否补挂无 dispatch 的补充准入规则（默认关）'),
  reactionStopGesture: Schema.boolean().default(false).description('官方 IM 表情回应中断手势(默认关): 开启后主人在当前活跃回合消息上点 ❌/🛑 可直接中断生成'),
});

/**
 * 递归给 schema 所有字段标 volatile（2026-09-24，适配 dsh 0.1.7）。
 *
 * 为什么：0.1.7 的 `settings.update()` 只接受 **schema 里声明为 volatile** 的字段
 * （dsh-settings 源码：`const form = volatileForm(schema); if (!form) throw new Error('Plugin entry "x" has no volatile fields')`）。
 * 本插件原先一个都没标 → 保存必被拒，只能退化成"自己改 profile patch"，
 * 于是踩出一连串类型写坏/密钥被覆盖的坑。标上之后宿主的正道写回就能用了。
 *
 * 旧版 schemastery（<3.18.4）没有 `.volatile()` → 自动跳过，两代通吃。
 */
/**
 * ⚠️ 故意**不标 volatile** 的字段：改它们需要"重新挂载插件"（重建 bot / 重连）。
 * 不标 volatile → loader 在配置变化时走 remount（plugin 重新 apply → bootstrap 重建 bot），
 * 这正是我们想要的"改密钥自动重连"，比自己写重连逻辑可靠。
 */

/**

/** 顶层 appId/appSecret 不标 volatile：改它们走 remount（重建 bot 连接）。 */

/** 插件导出的 Config：宿主用它推导设置表单、校验并写回。 */
export const ConfigSchema = ConfigSchemaRaw;

/* ⚠️ 2026-09-24 事故回退：不要在这里标 volatile！
 * 曾用 ConfigSchemaRaw.volatile() 让整份 Config 可热改（绕开 "no volatile fields"），
 * 结果把配置写入变成自反馈闭环：插件写 profile patch → 宿主当 volatile 变更热提交
 * → 插件重读配置 → 凭据仍无效就再写/再扫码 → 无限循环（dsh 启动卡死刷二维码）。
 * 结论：volatile 只适合"改了不需要插件做副作用"的字段；本插件配置几乎都与 bot 生命周期相关。
 * 设置页保存改由插件自己读写 profile 配置处理（见 settings-host.js）。 */
