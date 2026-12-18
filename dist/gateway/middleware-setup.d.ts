/**
 * 2026-11-14：读盘逻辑已抽到 eatures/auto-recall.ts —— **两处必须同一份**。
 *   原来这里磁盘优先、bootstrap 只读闭包，导致 dryRun 在一条路径上生效、另一条上失效。
 */
/**
 * SDK 中间件编排
 *
 * 根据插件配置组装 SDK 内置中间件链（洋葱模型）。
 * 中间件负责过滤与上下文富化；最终消息统一由 bot.on('message') 处理转发。
 */
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.js';
import type { SessionManager } from '../session/index.js';
import type { Logger } from '../types.js';
import { type WakeBusy } from '../features/ext-inbound.js';
export declare function computeWakeBusy(pluginCtx: unknown, manager: SessionManager, scope: 'group' | 'c2c', peerId: string, logger: Logger): Promise<WakeBusy>;
export declare function setupMiddlewares(bot: QQBot, config: ImQQBotConfig, manager: SessionManager, logger: Logger, 
/** ★ 插件的 cordis ctx —— 传给自定义命令当"内核句柄"（env.ctx），见 ext-capabilities.ts */
pluginCtx?: unknown, 
/**
 * ★ 4.2：清理钩子登记器（网关 dispose 时回调）。
 *   `debounceLayer` 的窗口 timer / INJECTORS 条目都是实例级的，热重建不清就会残留。
 */
onDispose?: (fn: () => void) => void): Promise<{
    isNoWakeConsumerReady: () => boolean;
}>;
//# sourceMappingURL=middleware-setup.d.ts.map