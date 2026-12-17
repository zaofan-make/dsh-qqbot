/**
 * /panel（别名 /指令面板）斜杠命令（仅主人白名单可用）
 *
 * 效果等同于点击 Dock 单会话设置里的「🤖 让 AI 帮配指令面板」：
 *  1. 仅向当前会话注册一次 `qq_panel_manage` 工具（不影响其他会话、平时零 token 开销）；
 *  2. 一次性注入官方 `/v2/panels` & `/v2/menu` 规则 + 已探测到的全部内置/扩展命令 + 已有面板快照；
 *  3. 唤醒当前会话的 AI 协助完成配置（支持直接跟自然语言需求，例如 `/panel 帮我给当前群配个常用命令面板`）。
 */
import type { SlashCommand } from '@tencent-connect/qqbot-nodejs';
import type { CommandDeps } from './types.js';
export declare function panelCommand({ manager, config, logger }: CommandDeps): SlashCommand;
//# sourceMappingURL=panel.d.ts.map