/**
 * ext-gateway-events.ts — QQ 网关 rawEvent 扩展订阅总线（按实例 settingsNs + appId 隔离）
 *
 * 背景：QQ 官方新增事件（如 GROUP_MEMBER_ROLE_CHANGE / GROUP_BOT_PERMISSION_CHANGE 等）
 * 经 SDK `bot.on('rawEvent')` 透传到插件，此前扩展只能看到 DSH 宿主的 `session/event`，
 * 拿不到 QQ 网关事件。
 *
 * 设计约束（遵循 docs/MAINTAINER-NOTES.md §26.3 多实例分桶铁律）：
 *  - **不以 `dataRoot` 作为主键**：同 profile 下多台机器人未单独配 `dataRoot` 时共用 `{cwd}/dshqqbot`，
 *    只按 `dataRoot` 分桶会导致 A 机器人的网关事件串到 B 机器人的扩展里；
 *  - 优先按 `settingsNs + appId` 组合键分桶（每实例天然唯一），仅在无 `settingsNs/appId` 的
 *    简单调用方/单测场景回退到规范化 `dataRoot`；
 *  - 支持 `ownerToken` 代次标识：网关重建/卸载时只清自己这一代，不误杀新网关刚挂上的监听；
 *  - 派发时先拍快照 + 逐个 try/catch + Promise 拒绝兜底，单个扩展异常绝不影响内置处理与其他扩展。
 */
import type { Logger } from '../types.js';
export type GatewayEventHandler = (eventType: string, data: unknown) => unknown | Promise<unknown>;
/**
 * 实例隔离作用域：
 *  - 推荐传对象 `{ settingsNs, appId, dataRoot }`（主键为 `settingsNs + appId`，彻底防共享 dataRoot 串台）；
 *  - 传纯字符串时视作 `{ dataRoot }`（兼容简单调用与单测）。
 */
export type GatewayEventScope = string | {
    settingsNs?: string;
    appId?: string;
    dataRoot?: string;
};
/** 计算网关事件总线的实例分桶键（优先 settingsNs + appId，无实例标识时再回退 dataRoot）。 */
export declare function resolveGatewayEventBucketKey(scope: GatewayEventScope | undefined): string;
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
}): () => void;
/**
 * 将一条 QQ 网关 rawEvent 派发给当前实例的所有匹配扩展监听器。
 * 单个监听同步抛错或异步 reject 均完全隔离，绝不抛向调用方。
 */
export declare function dispatchGatewayEvent(scope: GatewayEventScope, eventType: string | undefined, data: unknown, logger?: Logger): number;
/**
 * 清理指定实例的扩展网关监听器。
 * 传入 `ownerToken` 时仅清理归属该代次的监听（热重启防误杀新代）；不传则清理整个实例桶。
 */
export declare function clearGatewayEventListeners(scope: GatewayEventScope, ownerToken?: unknown): number;
//# sourceMappingURL=ext-gateway-events.d.ts.map