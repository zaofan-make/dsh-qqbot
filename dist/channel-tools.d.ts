import type { ImQQBotConfig, ToolScope, DockTabCap } from './config.js';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionManager } from './session/session-manager.js';
import type { QQBotSender } from './transport/outbound-buffer.js';
import { builtinMountGen, bumpBuiltinMountGen } from './shared/mount-gen.js';
export { builtinMountGen, bumpBuiltinMountGen };
/** qqChannel service 形状：由 dsh-qqbot 在 QQ 会话 ctx 上 provide */
export interface QQChannel {
    manager: SessionManager;
    sender: QQBotSender;
}
export declare const name = "qqbot-channel-tools";
export declare const inject: string[];
/** 某实例的标识：优先**人设 id**（config.preset），没配才回落工作区目录名 */
export declare function instanceTagOfManager(m: unknown): string;
/** 写登记（工具侧用；原子写入并返回成功与否，失败必须留痕，不能静默返回 ok:true） */
export declare function writeContextPending(dataRoot: string, sessionKey: string, o: unknown): boolean;
/** 读登记（session-manager 的 pre-step 用） */
export declare function readContextPending(dataRoot: string, sessionKey: string, expectSessionId?: string): {
    mode?: string;
    keep?: number;
    sessionId?: string;
    summary?: ContextSummaryRecord | null;
    phase?: string;
    at?: number;
    droppedAnchorId?: number;
} | undefined;
export declare function clearContextPending(dataRoot: string, sessionKey: string, expectSessionId?: string): void;
/** 兜底指纹（仅兼容旧格式无 id 字段的摘要文件） */
export declare function summaryFingerprint(text: string): string;
/**
 * 归一化 `keep`。
 * ★ 2026-12-08（M1 修）：原来只判 `Number.isFinite(Number(raw))` —— 而 `Number(null)` /
 *   `Number('')` / `Number(false)` **都是 0**，于是模型传 `keep: null`（它只是想表达"用默认"）
 *   会被当成 **0 = 把历史全清**。这里显式判：只有真的数字（或非空数字字符串）才采信。
 */
export declare function normalizeKeep(raw: unknown, dflt?: number): number;
export interface ContextSummaryRecord {
    id: string;
    sessionId: string;
    text: string;
    at: number;
}
/**
 * 写入摘要（每次生成独立随机 id，存 JSON 并绑 `sessionId`）。
 * @returns 写成功与否；调用方必须看返回值：写失败就别登记压缩。
 */
export declare function writeContextSummary(dataRoot: string, sessionKey: string, text: string, sessionId?: string): boolean;
/**
 * 压缩**成功**后调用：校验 sessionId 后把随 pending 登记（或旧版 `.summary.txt`）的摘要提升为 `.summary.ready.txt`。
 * ★ M3：若同会话已有一份尚未确认落库的 `.ready.txt`，将两份正文合并后以新 id 原子替换，
 *   防止 Turn N+2 刚注入 S1 又提升 S2 时若本回合取消导致 S1 永久丢失。
 * ★ CodeRabbit r4838290082 / r4838290101：保留纯原子替换（不回退 copyFileSync）；
 *   inlineSummary === null 表示本次压缩明确不带摘要，不兜底提升任何残留 `.summary.txt`。
 * @returns true = 提升成功；false = 无本会话摘要或提升失败
 */
export declare function promoteContextSummary(dataRoot: string, sessionKey: string, expectSessionId?: string, inlineSummary?: ContextSummaryRecord | null): boolean;
/** 读待注入摘要（只读，**绝不删**）。没有 / 属于别的会话 / 读失败 → undefined；调用方据返回值决定要不要动。 */
export declare function readReadySummary(dataRoot: string, sessionKey: string, expectSessionId?: string): {
    id: string;
    text: string;
    at: number;
} | undefined;
/** 这条路（压缩前）的摘要是否存在 */
export declare function hasUnpromotedSummary(dataRoot: string, sessionKey: string, sessionId?: string): boolean;
/** 交付完成（surface 里确认到了、且属于本会话）→ 删掉；指定 expectSessionId 时仅在确认匹配后才删 */
export declare function dropReadySummary(dataRoot: string, sessionKey: string, expectSessionId?: string): void;
/**
 * ready 槽位是否被占 —— **只看文件在不在**，不做内容解析。
 * ★ 2026-12-08：临时 `EACCES`/`EIO` 时 `readReadySummary` 会返回 undefined，
 *   调用方若拿它判断"槽位空闲"，紧接着的 promote（`renameSync`）就会把那份
 *   只是临时读不出来的**未交付摘要**直接覆盖掉。存在性判断没有这个洞。
 */
export declare function hasReadySummaryFile(dataRoot: string, sessionKey: string, sessionId?: string): boolean;
/**
 * ready 槽位状态（★ 2026-12-08 · CodeRabbit Major）：
 *   `free`    = 确实没有（可以补提升）
 *   `blocked` = 有内容 / 读不出来（EACCES、EIO、归属不符）/ 隔离失败 —— 一律不许覆盖
 *
 * 与 `hasReadySummaryFile` 的区别：**确认损坏（corrupt）的文件可以挪走**，
 * 否则一份坏 JSON 会把恢复队列里的 A 永久挡死（它读不出来，也永远等不到槽位空）。
 * 挪走是保留原始字节的（改名到 `.corrupt.<ts>`），不是删除。
 */
export declare function checkReadySummarySlot(dataRoot: string, sessionKey: string, expectSessionId?: string): 'free' | 'blocked';
/** 清掉"写了但压缩没成功"的摘要；指定 expectSessionId 时仅在确认匹配后才删 */
export declare function clearUnpromotedSummary(dataRoot: string, sessionKey: string, expectSessionId?: string): void;
/**
 * 恢复记录里额外携带的 Write-Ahead 信息。
 * ★ 2026-12-08（CodeRabbit Major）：把「这次要裁到哪里」也存进来 ——
 *   `droppedAnchorId` 裁剪一提交就会从 surface 里消失，它本身就是「裁剪已完成」的凭据，
 *   进程崩在任何一点都能靠它判重，不依赖内存水位。
 */
export interface NeedPromoteExtra {
    droppedAnchorId?: number;
    /** 'pre-trim' = 裁剪前预写（还没确认裁完）；缺省 = 旧的"已裁完、待提升" */
    stage?: string;
}
export type PendingSummaryRecord = ContextSummaryRecord & NeedPromoteExtra;
export interface NeedPromoteState {
    at?: number;
    items: PendingSummaryRecord[];
    /** 是否还有磁盘上的 `.summary.txt` 待提升 */
    needFile?: boolean;
    /**
     * ★ 2026-12-08（CodeRabbit Major）：**磁盘文件型标记也要带 Write-Ahead 字段**。
     *   原来 `.file` 只写 `{at}`，一旦裁剪提交失败，下回合会把从未裁剪的 `.summary.txt`
     *   当"已裁完"直接解锁交付。现在它和 items 走同一套 stage/anchor 判定。
     */
    fileStage?: string;
    fileAnchor?: number;
}
export type ReadNeedPromoteResult = {
    kind: 'ok';
    state: NeedPromoteState;
} | {
    kind: 'missing';
} | {
    kind: 'error';
};
export declare function hasSummaryNeedPromote(dataRoot: string, sessionKey: string, sessionId?: string): boolean;
export declare function readSummaryNeedPromote(dataRoot: string, sessionKey: string, sessionId?: string): ReadNeedPromoteResult;
/**
 * 登记"待提升"：**写自己的文件，不读旧文件** —— 所以旧文件读不出来也不影响新摘要落盘。
 * @returns 是否写成功（调用方必须看：失败时**不能**删 pending，否则正文就没了）
 */
export declare function markSummaryNeedPromote(dataRoot: string, sessionKey: string, sessionId?: string, inlineSummary?: ContextSummaryRecord | null, extra?: NeedPromoteExtra): boolean;
/**
 * 清理待提升记录。
 * @param doneKey 不传 = **整删**（`/new` 换代）；`'file'` = 只清磁盘文件待提升标记；id = 只摘那一项。
 */
export declare function clearSummaryNeedPromote(dataRoot: string, sessionKey: string, sessionId?: string, doneKey?: string): void;
export declare function clearSessionCompactArtifacts(dataRoot: string, sessionKey: string, expectSessionId?: string): void;
export declare function setChannelBridge(b: QQChannel | undefined): void;
export declare function removeChannelBridge(manager: SessionManager | undefined): void;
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
 * Dock 单会话设置「🤖 让 AI 帮配指令面板」桥接出口：
 *  1. 严格精确匹配目标运行实例（绝不回退 managers[0] 串打其他账号）；
 *  2. 前置检查 outboundMode === 'nothink'，避免未唤醒却误报成功；
 *  3. 按需向当前会话注册 `qq_panel_manage` 工具并授予一次性 Dock 回合信任；
 *  4. 拼装一次性指令面板指南（区分查询失败与真实空列表）并复用同一经过验证的 mgr 唤醒 AI。
 */
export declare function askAiToConfigurePanels(ns: string, scope: 'group' | 'c2c', peerId: string, requirement?: string): Promise<{
    ok: boolean;
    msg: string;
    toolEnabled?: boolean;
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