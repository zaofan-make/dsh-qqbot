/**
 * ext-gateway-events.ts — QQ 网关 rawEvent 扩展订阅总线（按实例 settingsNs 隔离）
 *
 * 背景：QQ 官方新增事件（如 GROUP_MEMBER_ROLE_CHANGE / GROUP_BOT_PERMISSION_CHANGE 等）
 * 经 SDK `bot.on('rawEvent')` 透传到插件，此前扩展只能看到 DSH 宿主的 `session/event`，
 * 拿不到 QQ 网关事件。
 *
 * 设计约束（遵循 docs/MAINTAINER-NOTES.md §26.3 多实例分桶铁律）：
 *  - **不以 `dataRoot` 作为主键**：同 profile 下多台机器人未单独配 `dataRoot` 时共用 `{cwd}/dshqqbot`，
 *    只按 `dataRoot` 分桶会导致 A 机器人的网关事件串到 B 机器人的扩展里；
 *  - 主键为实例级 `settingsNs`（全插件唯一实例槽，与 `session-registry` / `schedule-store` / `qq-approval` 同口径；
 *    无 `settingsNs` 时回退 `appId`，再无则回退规范化 `dataRoot`），消除某侧漏传 `appId` 导致静默不同桶的风险；
 *  - 支持 `ownerToken` 代次标识 + 活跃网关默认 `activeOwnerByKey`：即使 `tools/` / `commands/` / `inbound/` 等
 *    非 hook 扩展未显式传 `ownerToken`，也会自动绑定当前网关代次并在热重建/卸载时统一回收；
 *  - 单桶监听数上限保护（`MAX_LISTENERS_PER_BUCKET = 128`），防止扩展重复注册导致无界泄漏；
 *  - 派发时先拍快照 + 每次调用前复核 `set.has(entry)`（防先执行者同步退订后者仍触发）+ 同步/异步异常隔离。
 */
import type { Logger } from '../types.js';
export type GatewayEventHandler = (eventType: string, data: unknown) => unknown | Promise<unknown>;
/**
 * 实例隔离作用域：
 *  - 推荐传对象 `{ settingsNs, appId, dataRoot }`（主键 `settingsNs`，其次 `appId`，最后 `dataRoot`）；
 *  - 传纯字符串时视作 `{ dataRoot }`（兼容简单调用与单测）。
 */
export type GatewayEventScope = string | {
    settingsNs?: string;
    appId?: string;
    dataRoot?: string;
};
/**
 * 统一构造网关事件实例作用域（bootstrap / ext-hooks / ext-capabilities 三处共用，防各处拼装飘移）：
 *  - 有显式 `settingsNs` → 直接采用；
 *  - 缺 `settingsNs` 但有 `appId` → 归一化为默认实例 `DEFAULT_NS`（`im-qqbot`）；
 *  - 两者均空（仅单测/极简场景）→ 保留 `dataRoot` 兜底。
 */
export declare function buildGatewayEventScope(input: {
    settingsNs?: unknown;
    appId?: unknown;
    dataRoot?: unknown;
}): {
    settingsNs: string;
    appId: string;
    dataRoot: string;
};
/** 单实例桶允许挂接的最大监听器数（防御工具/入站扩展在每次触发时重复注册未退订导致泄漏） */
export declare const MAX_LISTENERS_PER_BUCKET = 128;
/** 计算网关事件总线的实例分桶键（优先 settingsNs，其次 appId，最后 dataRoot）。 */
export declare function resolveGatewayEventBucketKey(scope: GatewayEventScope | undefined): string;
/** 登记指定实例当前活跃的网关代次（bootstrapGateway 启动时调用）。 */
export declare function setActiveGatewayOwner(scope: GatewayEventScope, ownerToken: unknown): void;
/** 读取指定实例当前活跃的网关代次（makeExtCaps 签发能力包时捕获，用于热重建后撤销旧能力包）。 */
export declare function getActiveGatewayOwner(scope: GatewayEventScope): unknown;
/** 判断指定代次是否仍是该实例当前活跃的网关代次。 */
export declare function isGatewayOwnerActive(scope: GatewayEventScope, ownerToken: unknown): boolean;
/**
 * 订阅指定实例的 QQ 网关 rawEvent。
 * @param scope 实例标识 `{ settingsNs, appId, dataRoot }`（或兼容单测的 dataRoot 字符串）
 * @param types 事件名或事件名数组，如 `'GROUP_MEMBER_ROLE_CHANGE'` / `['GROUP_MEMBER_ROLE_CHANGE', 'GROUP_BOT_PERMISSION_CHANGE']` / `'*'`
 * @returns 幂等退订函数
 */
export declare function registerGatewayEventListener(scope: GatewayEventScope, types: string | string[], handler: GatewayEventHandler, opts?: {
    logger?: Logger;
    ownerToken?: unknown;
    label?: string;
    onReject?: (reason: string) => void;
}): () => void;
/**
 * 将一条 QQ 网关 rawEvent 派发给当前实例的所有匹配扩展监听器。
 * 单个监听同步抛错或异步 reject 均完全隔离，绝不抛向调用方。
 */
export declare function dispatchGatewayEvent(scope: GatewayEventScope, eventType: string | undefined, data: unknown, logger?: Logger): number;
/**
 * 清理指定实例的扩展网关监听器。
 * 传入 `ownerToken` 时仅清理归属该代次的监听（热重启防误杀新代），并在活跃代次仍为该 token 时清除活跃登记；
 * 不传则清理整个实例桶与活跃代次登记。
 */
export declare function clearGatewayEventListeners(scope: GatewayEventScope, ownerToken?: unknown): number;
//# sourceMappingURL=ext-gateway-events.d.ts.map