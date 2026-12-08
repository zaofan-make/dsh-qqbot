import type { ImQQBotConfig, ToolScope, DockTabCap } from './config.js';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionManager } from './session/session-manager.js';
import type { QQBotSender } from './transport/outbound-buffer.js';
/** qqChannel service 形状：由 dsh-qqbot 在 QQ 会话 ctx 上 provide */
export interface QQChannel {
    manager: SessionManager;
    sender: QQBotSender;
}
export declare const name = "qqbot-channel-tools";
export declare const inject: string[];
/** 某实例的标识：优先**人设 id**（config.preset），没配才回落工作区目录名 */
export declare function instanceTagOfManager(m: unknown): string;
/** 写登记（工具侧用；session-manager 在压缩完成后也要改写它 → phase='inject'） */
export declare function writeContextPending(dataRoot: string, sessionKey: string, o: unknown): void;
/** 读登记（session-manager 的 pre-step 用） */
export declare function readContextPending(dataRoot: string, sessionKey: string, expectSessionId?: string): {
    mode?: string;
    keep?: number;
    sessionId?: string;
    summary?: string;
} | undefined;
export declare function clearContextPending(dataRoot: string, sessionKey: string): void;
/** 摘要条目：`at` 是它被写下的时刻，用来和压缩水位比 */
export interface ContextSummaryItem {
    id: string;
    text: string;
    at: number;
    sessionId?: string;
}
/**
 * 读取结果**必须分四种**，不能只返回数组：
 *   · `none`        确实没有（文件/目录都不在）—— 可以清恢复状态
 *   · `other-session` 有文件，但都是**别的会话**的（比如打开历史会话时读到当前会话的 key）
 *                     —— **绝不能清任何状态**
 *   · `error`       读/解析失败 —— 同样绝不清状态，只记诊断
 *   · `ok`          正常
 */
export type ContextSummariesRead = {
    kind: 'ok';
    items: ContextSummaryItem[];
} | {
    kind: 'none';
} | {
    kind: 'other-session';
} | {
    kind: 'error';
    error: unknown;
};
/** 压缩水位的读取结果，同样是三态（读失败不能当成「没有压过」） */
export type CompactDoneRead = {
    kind: 'ok';
    at: number;
} | {
    kind: 'none';
} | {
    kind: 'error';
    error: unknown;
};
/**
 * 追加一条摘要（**一条一个文件，绝不覆盖旧的**）。
 * @returns 写成功返回条目（含 id / at），失败返回 undefined。调用方**必须看返回值**：
 *   写失败却照样登记压缩 = "历史被压掉了、摘要却拿不出来"，不可逆。
 */
export declare function appendContextSummary(dataRoot: string, sessionKey: string, o: {
    text: string;
    sessionId?: string;
}): ContextSummaryItem | undefined;
/**
 * 读全部待交付摘要 —— **四态**。
 * 调用方必须区分：`none` 才可以清状态；`other-session` / `error` **一律不许动任何状态**
 * （打开历史会话时会读到当前会话的 key、临时 IO 错误也不代表摘要不存在）。
 */
export declare function readContextSummaries(dataRoot: string, sessionKey: string, expectSessionId?: string): ContextSummariesRead;
/** 删除一条已交付的摘要（只在确认它真的进了 surface 之后调） */
export declare function dropContextSummary(dataRoot: string, sessionKey: string, id: string): void;
/**
 * 抬高「压缩水位」= 这次压缩**真的成功了**。只有 `摘要.at <= 水位` 的摘要才允许交付。
 * ⚠️ 水位**只增不减**（并发/重放不能让它回退，否则已经交付过的判据会被推翻）。
 */
export declare function markCompactDone(dataRoot: string, sessionKey: string, at?: number): boolean;
/** 读压缩水位（三态：**读失败绝不能当成"没压过"**，否则会把可交付的摘要一直压着） */
export declare function readCompactDone(dataRoot: string, sessionKey: string): CompactDoneRead;
export declare function setChannelBridge(b: QQChannel | undefined): void;
/** 装载本插件时把 qqChannel 一并注入(由 dsh-qqbot setup 提供) */
/**
 * @param opts.dataRoot 本实例的数据根（**显式传**，不要让函数自己去猜）。
 *   ★ 2026-11-06 事故：多实例下 `extRoot` 原来按
 *   `qqCh?.dataRoot || 全局桥[最后一个]?.dataRoot || ctx.cwd || process.cwd()` 解析，
 *   而 `channelBridges` 末尾可能是**另一个实例**的桥 ⇒ 加载了隔壁的数据根
 *   ⇒ 本实例 `.qqbot-extensions/tools` 里那 30 个工具一个都没注册（只剩有 expose 的 5 个）。
 *   调用方（session-manager）知道自己是谁，必须把根传进来。
 * @param opts.cwd 本实例的工作目录（扩展 runner 的 env.cwd）
 */
/**
 * @param opts.config 当前插件配置（2026-11-26，issue #94 加）。
 *   装载方 SessionManager 手里有 `this.config`，沿参数链传进来即可 ——
 *   这样工具可见性判定能读到用户配置，不必去猜或读全局。
 */
export declare function apply(ctx: Context, opts?: {
    dataRoot?: string;
    cwd?: string;
    agent?: unknown;
    config?: ImQQBotConfig;
}): Promise<void>;
/**
 * host 面板用(2026-09-13 主人要的「让ai写」按钮):
 * **照抄定时任务的做法** —— 伪造一条消息直接调 handleInbound 唤醒该群/私聊的 AI 回合
 * (见 features/scheduler.ts fireTask: 与 SDK 消息同形, messageId 空 → 出站自动走主动推送;
 *  senderName 用中性名、不打假 (@you), 防污染主人交互记忆)。
 *
 * 为什么不复用高层轮子: wakeSessionAgent 要先配"群组管理器会话"; injectSynthetic 是塞聚合窗口(要等人停口);
 *  而面板按钮要的是**立刻触发** —— 与"定时任务到点必须触发回合"同理, 直调 handleInbound 最贴合。
 *
 * host 半边(settings-host.js) 通过 import('@zaofan/dsh-qqbot/channel-tools') 调用(manager 只在插件侧)。
 */
export declare function askAiToWriteSamples(ns: string, scope: 'group' | 'c2c', peerId: string): Promise<{
    ok: boolean;
    msg: string;
}>;
/**
 * 「伪造一条用户消息 → 直调 handleInbound 唤醒该会话 AI」的共用实现(2026-10-05 抽出来)。
 *
 * 原实现只服务"让ai写样例库"; botplay 自定义事件也要同一条路(面板「🤖 让 AI 写」),
 * 于是把可复用的骨架抽到这里, 只有 senderName/正文不同 —— 两处行为完全一致, 少一套要维护的语义。
 *
 * 细节(继承自 2026-09-13 的样例库版本, 不要改):
 *   · messageId 留空 → 出站自动走**主动推送**(不受 5 条被动回复限制);
 *   · senderName 用中性名、正文不打假 (@you) → 防污染主人交互记忆;
 *   · 与定时任务 fireTask 同姿势(伪造消息唤醒回合), 而不是塞聚合窗口(那个要等人停口)。
 */
export declare function askAiToWriteFakeMsg(ns: string, scope: 'group' | 'c2c', peerId: string, senderName: string, prompt: string): Promise<{
    ok: boolean;
    msg: string;
}>;
/**
 * 面板用: 某实例的自定义事件模块状态(路径/是否存在/mtime/hooks/加载错误)。
 * 未注册实例返回 [] (面板显示"未就绪", 不报错)。
 */
export declare function botplayExtStatus(ns: string): {
    file: string;
    path: string;
    exists: boolean;
    mtime: number;
    loadedMtime: number;
    name: string;
    error: string;
    hooks: string[];
}[];
/** 面板「🔄 重载模块」用: 热重载指定模块(空=全部); 不重启宿主 */
export declare function reloadBotplayExt(ns: string, file?: string): {
    ok: boolean;
    msg: string;
};
export declare function setBotplayWritePrompt(text: string): void;
/**
 * 「让 AI 写」自定义事件: 把拼好的提示词当作**用户消息**唤醒该群/私聊的 AI 回合。
 *
 * 提示词由 host 现拼(需求原文 + 官方文档链接 + 自定义事件契约 + 环境信息 + 要求), 这里只负责"送进去"。
 * 参考资料给的是**官方文档链接**(不随包塞本地镜像) —— 理由见 settings-host.js 的 apiV2DocLinks 注释。
 */
export declare function askAiToWriteBotplayEvent(ns: string, scope: 'group' | 'c2c', peerId: string): Promise<{
    ok: boolean;
    msg: string;
}>;
/**
 * 这个工具在**当前配置**下是否可见。
 *
 * 判定顺序：单项覆盖 → 类开关 → 默认可见。
 * `overrides` 优先是刻意的：用户先按类关掉 10 个群工具，再单独把 group_kick 勾回来，是可预期的。
 */
export declare function toolVisible(name: string, scope: ToolScope, config: ImQQBotConfig | undefined): boolean;
/**
 * dock 标签的可见性。语义基准：**client 的 dockOn() 必须与此逐行一致**
 * （overrides → classes → true，且都用 `typeof === 'boolean'` 严格判）。
 * client 是手写 bundle（不 import dist），两者是**双源同步**关系 ——
 * 改这里记得同步改 `client/qqbot-settings.js` 的 visOf()。
 */
export declare function dockTabVisible(key: string, cap: DockTabCap, config: ImQQBotConfig | undefined): boolean;
export declare function setCtxSmartText(t: string): void;
export declare function getCtxSmartText(): string;
/**
 * 按会话开关**动态**注册/注销三个上下文工具（context_memo / context_compact / context_drop）。
 * 由 session-manager 在每个回合的 pre-step 里调用（拿 rec.agentCtx）。
 * 这样面板一改开关，**下一回合就生效**，不需要重启，也没有"apply 时读全局变量"的时序竞态。
 */
/**
 * ★ 2026-11-06（主人实测：web 回合里 outbound_mode 报「出站模式切换器未注册(ns=(未指定))」）：
 *   内置工具本身注册上了，但**执行时拿不到会话坐标** —— `ctxEnvMap` 只在
 *   `syncContextTools`（pre-step）/`syncChannelScopedTools`（claimed）里写，
 *   而我在 `agent/created` 里只调了 `mountChannelTools`，没写坐标
 *   ⇒ 工具跑起来 `findSessionRec` 查不到 ns/dataRoot。
 *   这里开一个小口子，让早期注册点也能把坐标种进去。
 */
export declare function setCtxEnv(agentCtx: unknown, env: {
    dataRoot?: string;
    sessionKey?: string;
}): void;
/**
 * ⚠️ 2026-11-26：**已废弃**（全仓无调用点）。qq_group_admin 现在只经
 * `syncChannelScopedTools` 注册，可见性由那里的 `toolVisible` 判定。
 * 若将来要复活本函数，必须补上同样的 toolVisible 判定，否则 issue #94 的洞会重新打开。
 */
export declare function syncContextTools(agentCtx: unknown, shouldHave: boolean, env?: {
    dataRoot?: string;
    sessionKey?: string;
}, reminderText?: string): void;
/** 按当前会话的「已领取集合」重设一次剪枝（幂等：deny 名单没变就不动） */
export declare function applyExtToolVisibility(agentCtx: unknown, selfTag?: string): void;
export declare function ensureExtToolsGlobal(globalCtx: unknown): void;
/**
 * ⚠️ 2026-11-26：**已废弃**（全仓无调用点）。理由同 syncContextTools ——
 * 它内部 `for (const t of [...ctxToolsRef(), ...qunAdminRef()])` 是无条件注册，
 * 复活前必须先接 toolVisible。
 */
export declare function ensureContextToolsGlobal(globalCtx: unknown): void;
/**
 * 按会话同步「上下文压缩三件套 + QQ 群管理」的**注册状态**（幂等）。
 *
 * @param agentCtx 该 QQ 会话的 agent 作用域（`record.agentCtx` 或 `agent.ctx`）
 * @param opts.ctxTools   要不要 context_memo / context_compact / context_drop（跟「无上下文·智能判断」开关）
 * @param opts.groupAdmin 要不要 qq_group_admin（跟 groupAdmin.enabled）
 * @param opts.dataRoot   会话坐标（工具执行时反查数据根用）
 * @param opts.sessionKey 会话坐标（备忘类工具要求非空）
 *
 * 失败策略：拿不到 `tools.register` 或注册抛错时**不记状态**（写 `__retry`），下一次 pre-step 重试；
 * 绝不影响会话主流程。
 */
export declare function syncChannelScopedTools(agentCtx: unknown, opts: {
    ctxTools: boolean;
    groupAdmin: boolean;
    dataRoot?: string;
    sessionKey?: string;
    /** 当前配置（2026-11-26，issue #94）：用来判 qq_group_admin 的可见性 */
    config?: ImQQBotConfig;
}): void;
/**
 * ⚠️⚠️ 2026-12-08 审查结论（Batch 2.8②）：**本函数目前没有任何调用点**。
 *   `git log -S` 追到引入它的 04ae54a（1.10.27 插件市场）→ 到 HEAD 为止，每个版本都只有
 *   这一处 `export function` 定义，**从来没有被调过**。所谓"停用扩展的剪枝不生效"，
 *   真根因是**压根没接上**，不是下面那个 `require`（`require` 只是"接了也会炸"的第二层）。
 *   下面这些修法（静态 import / WeakMap 分桶）都是**为将来接线准备好的正确形态**，
 *   ≠ "剪枝已生效"。要真正接上还差一步：`ExtensionToolDef` 不带源文件绝对路径
 *   （extension-store.ts 里 `abs` 只是局部变量，没进 def），得先把它暴露出来，
 *   才能在注册工具处构造 `"toolName\u0000absPath"` 数组。
 */
export declare function applyExtDisabledRestrict(agentCtx: unknown, dataRoot: string, extToolNames: string[]): void;
export declare function restrictContextTools(agentCtx: unknown, shouldHave: boolean, env?: {
    dataRoot?: string;
    sessionKey?: string;
}): void;
//# sourceMappingURL=channel-tools.d.ts.map