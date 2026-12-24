/**
 * 官方 DSH IM 栈双路劫持与多实例认领协调器（P0 Hook Spike）
 *
 * 核心不变量（见 docs/未完成/CHANNEL-ADAPTER-DESIGN.md v4）：
 * 1. 默认零开销：未配置认领（config.officialImClaims / env DSH_QQBOT_CLAIM_IM）且未开启探测时立即 no-op。
 * 2. 枚举优先走 `rootOf(ctx).get('imConnector')`，按真实 `ImBotState.kind` 读取状态与 `access.dispatch` / `owner`。
 * 3. 多 QQ 实例根级协调器（修复 M4）：
 *    - 所有 QQ 实例共享同一个根协调器，合并所有实例的 `activeQqAppIds` 与 `officialImClaims`；
 *    - 后挂载的 QQ 实例若带入与已认领 `qq:<appId>` 冲突的 appId，协调器立刻卸载冲突 runtime 防互踢；
 *    - 引用计数生命周期：单个 QQ 实例重载/停用不会连坐拆毁其他实例还在用的桥接器。
 * 4. 压赢 `im-session-commands`：`im/message` 挂载 `{ prepend: true }`，并在 `ready` / `loader.await()` /
 *    macrotask / `im` 服务就绪时重新置顶。
 * 5. 双路挂载 + 派发期仲裁：`im/message` 主路仅在 `handleEnvelope` 返回 `{ handled: true }` 时拦截并阻断
 *    官方 `ImDispatcher`；`message` 兜底路派发期查 `root.get('im')` 动态让流。
 * 6. 绝不自动 `ctx.im.sessions.reset()`；按需补挂无 `dispatch` 的补充 `source`（显式 `chats:[], users:[]`），
 *    且当机器人切回 `all` 或被禁用时自动撤回。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { DshAgentRegistry } from '../session/index.js';
import type { DiscoveredOfficialBot, ImConnectorStateLike } from './types.js';
export interface InstallOfficialImBridgeOptions {
    /** 本实例自研 SDK 正在使用的 QQ appId 集合（跨实例合并用于 QQ 双连碰撞防护） */
    activeQqAppIds?: readonly string[];
    /** 显式覆盖认领列表（测试或手动调用） */
    claimsOverride?: readonly string[];
    /** true = 一等 `transport: 'official-im'` 账号模式（独立 settingsNs/cwd/dataRoot/outboundMode + 同步在线状态） */
    ownedByInstance?: boolean;
    /** 是否在官方 bot 为「仅主人」时自动补挂无 dispatch 的补充 source */
    provideSupplementalSource?: boolean;
    /** 是否启用启动期 hold/release 闸门（等待 loader.await() 完成后放行普通入站消息，交互回调始终豁免秒回 Toast） */
    holdUntilLoaderSettled?: boolean;
    /** 读取环境变量的源（测试可注入） */
    env?: NodeJS.ProcessEnv;
}
export interface OfficialImBridgeHandle {
    readonly active: boolean;
    claimedIds(): string[];
    listDiscoveredBots(): DiscoveredOfficialBot[];
    rePrepend(): void;
    syncLiveConfig(live: ImQQBotConfig): void;
    dispose(): Promise<void>;
}
/** 解析要认领的官方机器人 satoriId 列表（一等账号传入 claimsOverride 时严格独占，不再合并环境认领） */
export declare function parseOfficialImClaims(config: Pick<ImQQBotConfig, 'officialImClaims'>, env?: NodeJS.ProcessEnv, claimsOverride?: readonly string[], ownedByInstance?: boolean): string[];
/** 检测 QQ 同 appId 双连碰撞：绝不允许自研 QQ SDK 与官方 QQ 连接器同连一个 appId */
export declare function checkQqAppIdCollision(satoriId: string, activeQqAppIds: Iterable<string>): string | undefined;
/** 按官方 `@deepseek-ai/dsh-im-connector` 真实判别联合 `ImBotState`（键为 `kind`）格式化状态 */
export declare function formatConnectorBotState(rawState: ImConnectorStateLike | string | undefined): string;
/** 枚举当前宿主中的官方 IM 机器人（优先 `imConnector`，回退 `root.bots`） */
export declare function discoverOfficialBots(ctx: Context): DiscoveredOfficialBot[];
/**
 * 登记当前根上下文上已启用的自研 QQ 实例 appId（零事件开销），返回幂等注销函数。
 * 若此时根上已有官方 IM 协调器认领了同号 `qq:<appId>`，立即触发撤回防双连互踢。
 */
export declare function registerActiveQqAppIds(ctx: Context, appIds: Iterable<string>, logger?: Logger): () => void;
/** 安装官方 IM 桥接器（多 QQ 实例自动并入同一根协调器，零双连漏洞与卸载连坐） */
export declare function installOfficialImBridge(ctx: Context, agents: DshAgentRegistry, baseConfig: ImQQBotConfig, logger: Logger, opts?: InstallOfficialImBridgeOptions): OfficialImBridgeHandle;
//# sourceMappingURL=hook.d.ts.map