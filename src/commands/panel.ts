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
import { resolveCommandTarget } from '../features/botplay.js';
import { buildPanelGuidePrompt, getCommandCatalog } from '../features/panel-manager.js';
import type { PanelRecord } from '../api/group-admin.js';

export function panelCommand({ manager, config }: CommandDeps): SlashCommand {
  return {
    name: ['panel', '指令面板'],
    description: '开启本会话的 AI 指令面板配置助手（按需注册面板工具并注入规则与命令清单，仅主人）',
    usage: '/panel [具体配置需求]',
    handler: async (cmdCtx) => {
      const requirement = String(cmdCtx.command?.raw ?? '').trim();
      const ns = String(config.settingsNs ?? '').trim() || 'im-qqbot';
      const { target } = resolveCommandTarget(cmdCtx as never);
      const scope: 'group' | 'c2c' = target.scope === 'c2c' ? 'c2c' : 'group';
      const peerId = String(target.targetId ?? '').trim();
      if (!peerId) return '⚠️ 无法识别当前会话，请在群聊或私聊中使用 `/panel`。';

      // 为本会话开启按需面板配置工具（若会话已在内存会立即挂上，否则在本次唤醒建会话时自动挂上）
      manager.enablePanelToolForPeer(scope, peerId);

      // 尽量拉取现有面板快照放进一次性引导，失败不阻塞
      let existingPanels: PanelRecord[] | undefined;
      const api = manager.mediaApi ?? manager.groupAdmin;
      if (api) {
        try {
          const [gRes, cRes] = await Promise.all([
            api.listPanels('group', { limit: 50 }),
            api.listPanels('c2c', { limit: 50 }),
          ]);
          const list: PanelRecord[] = [];
          if (gRes.ok && Array.isArray(gRes.data?.records)) list.push(...gRes.data.records);
          if (cRes.ok && Array.isArray(cRes.data?.records)) list.push(...cRes.data.records);
          // 仅对与本会话同场景的 specific 面板补查绑定状态（最多 10 个，防拖慢命令响应）
          const toDetail = list.filter((p) => p.scope === scope && p.target_type === 'specific').slice(0, 10);
          await Promise.all(toDetail.map(async (p) => {
            const det = await api.getPanel(p.panel_id);
            if (det.ok && det.data) {
              p.group_openids = det.data.group_openids;
              p.user_openids = det.data.user_openids;
            }
          }));
          existingPanels = list;
        } catch {
          /* 拉取失败不影响引导，AI 仍可用 qq_panel_manage 现场查 */
        }
      }

      const guide = buildPanelGuidePrompt({
        ns,
        scope,
        peerId,
        commands: getCommandCatalog(ns),
        existingPanels,
        requirement,
      });

      return {
        wake: {
          content: guide,
          senderName: '指令面板配置',
        },
      } as unknown as string;
    },
  };
}
