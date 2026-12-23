/**
 * 官方 IM 共享入站业务管线（P1 · 平台无关：飞书 / Telegram / Discord / Slack / 钉钉 / 企业微信等通用）
 *
 * 将官方 IM 信封桥接到本插件既有的成熟业务中间件栈，做到与 QQ 自研通道能力对齐且零重复造轮子：
 *   1. `materializeOfficialMedia`：借 `ctx.im.media.readFile` 落盘图片（进 StickerStore 或受控附件目录 + `image-path-cache`）与非图片文件（`downloadedFiles`）
 *   2. `attributionLedger` + `historyRecorder`：引用归属回填 + 消息历史台账 + 分段台账
 *   3. `runEarlyInboundExtensions`（`onInbound` 早挂点：annihilate / rewrite / forceWake / silentOnly）
 *   4. `mediaHistoryBuffer`：按机器人隔离的群历史缓冲（含媒体折叠与 @ 标注）
 *   5. `stickerActivityRecorder` + `chatLedgerRecorder`：表情包活性闸门 + Dock 聊天台账
 *   6. 官方 IM `@` 门控（`requireMention` + `forceWake` 豁免）
 *   7. `runInboundExtensions`（`onDecide` 晚挂点）
 *   8. `debounceLayer`：连发防抖聚合 + 忙回合 `queue`/`interject` + `injectSynthetic` + `nothink`
 *   9. 统一斜杠命令层（`/im-send-file` / `/stop` / `/new` / `/status` / `/help` + 全部内置命令 + 用户扩展命令，按平台屏蔽 QQ 专属 `/panel`）
 *  10. 群冷却调度（`freeIntervalSec` / `mentionIntervalSec` + 未回复自动回滚 `qqCooldownRollback`）
 *  11. `handleInbound`：本地小模型价值评分、好感度/熟识度、群友小传、自定义提醒、图片聚合、无上下文分段压缩、`onWake` 唤醒钩子！
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { SessionManager } from '../session/index.js';
import type { Logger } from '../types.js';
import type { OfficialImSender } from './sender.js';
import { type ImCoreBotLike, type ImServiceLike, type InboundEnvelope } from './types.js';
export interface OfficialImPipelineOptions {
    ctx: Context;
    config: ImQQBotConfig;
    manager: SessionManager;
    sender: OfficialImSender;
    logger: Logger;
    satoriId: string;
    platform: string;
    label: string;
    officialOwners: Set<string>;
    allowSendFileCmd: boolean;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => ImCoreBotLike | undefined;
}
export interface OfficialImPipelineHandle {
    init(): Promise<void>;
    dispatch(env: InboundEnvelope, state: {
        committed: boolean;
    }): Promise<{
        handled: boolean;
        reason?: string;
    }>;
    clearPendingSilent(peerKey: string): void;
    dispose(): void;
}
export declare function createOfficialImPipeline(opts: OfficialImPipelineOptions): OfficialImPipelineHandle;
//# sourceMappingURL=pipeline.d.ts.map