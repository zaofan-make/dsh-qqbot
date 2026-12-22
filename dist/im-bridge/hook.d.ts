/**
 * 官方 DSH IM 栈双路劫持与认领桥接器（P0 Hook Spike）
 *
 * 核心不变量（见 docs/未完成/CHANNEL-ADAPTER-DESIGN.md v4）：
 * 1. 默认零开销：未配置认领（config.officialImClaims / env DSH_QQBOT_CLAIM_IM）且未开启探测时立即 no-op。
 * 2. 枚举优先走 `rootOf(ctx).get('imConnector')`，回退 `rootOf(ctx).bots`。
 * 3. QQ 同 appId 双连互斥：绝不允许同时通过官方栈认领已由本插件自研 SDK 连接的 QQ appId。
 * 4. 压赢 `im-session-commands`：`im/message` 挂载 `{ prepend: true }`，并在 `ready` / `loader.await()` /
 *    macrotask / `im` 服务就绪时重新置顶（先注销再 `prepend: true`），确保排在官方命令插件之前。
 * 5. 双路挂载 + 派发期仲裁：`im/message` 主路返回 `{ kind: 'handled', by: 'im-qqbot' }` 不调 `next()` 彻底
 *    阻断官方单会话 `ImDispatcher`；`message` 兜底路派发期查 `root.get('im')` 动态让流。
 * 6. 绝不自动 `ctx.im.sessions.reset()`；按需可选补挂无 `dispatch` 的补充 `source` 并在卸载时撤回。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { DshAgentRegistry } from '../session/index.js';
import type { DiscoveredOfficialBot } from './types.js';
export interface InstallOfficialImBridgeOptions {
    /** 本插件自研 SDK 正在使用的 QQ appId 集合（用于 QQ 双连碰撞防护） */
    activeQqAppIds?: readonly string[];
    /** 显式覆盖认领列表（测试或手动调用） */
    claimsOverride?: readonly string[];
    /** 是否在官方 bot 为「仅主人」时自动补挂无 dispatch 的补充 source */
    provideSupplementalSource?: boolean;
    /** 读取环境变量的源（测试可注入） */
    env?: NodeJS.ProcessEnv;
}
export interface OfficialImBridgeHandle {
    readonly active: boolean;
    claimedIds(): string[];
    listDiscoveredBots(): DiscoveredOfficialBot[];
    rePrepend(): void;
    dispose(): Promise<void>;
}
/** 解析要认领的官方机器人 satoriId 列表（如 `lark:cli_abab8382cb381bcd`） */
export declare function parseOfficialImClaims(config: Pick<ImQQBotConfig, 'officialImClaims'>, env?: NodeJS.ProcessEnv, claimsOverride?: readonly string[]): string[];
/** 检测 QQ 同 appId 双连碰撞：绝不允许自研 QQ SDK 与官方 QQ 连接器同连一个 appId */
export declare function checkQqAppIdCollision(satoriId: string, activeQqAppIds: readonly string[]): string | undefined;
/** 枚举当前宿主中的官方 IM 机器人（优先 `imConnector`，回退 `root.bots`） */
export declare function discoverOfficialBots(ctx: Context): DiscoveredOfficialBot[];
/** 安装官方 IM 桥接器（幂等：同一根 Context 只挂一次） */
export declare function installOfficialImBridge(ctx: Context, agents: DshAgentRegistry, baseConfig: ImQQBotConfig, logger: Logger, opts?: InstallOfficialImBridgeOptions): OfficialImBridgeHandle;
//# sourceMappingURL=hook.d.ts.map