import type { GroupAdminClient, MenuConfig, PanelItem, PanelRecord } from '../api/group-admin.js';
export interface CommandCatalogEntry {
    /** 主命令名（不带前导 /） */
    name: string;
    /** 别名列表（不含主名，不带 /） */
    aliases: string[];
    description: string;
    usage: string;
    source: 'builtin' | 'extension';
    /** 是否仅主人/管理员可用（供面板勾选 only_admin 参考） */
    ownerOnly: boolean;
}
/** 由 middleware-setup 在首次启动及热重载命令表时发布本实例命令目录 */
export declare function publishCommandCatalog(ns: string, builtinCmds: unknown[], extCmds: unknown[]): CommandCatalogEntry[];
/** 读取指定实例当前已探测到的命令目录（严格按 settingsNs 精确匹配，绝不跨实例回退） */
export declare function getCommandCatalog(ns?: string): CommandCatalogEntry[];
/** 按官方口径计算字符宽（1 个非 ASCII 汉字算 2 字符，ASCII 算 1） */
export declare function weightedCharLen(s: string): number;
export declare function validatePanelItems(rawItems: unknown): {
    ok: true;
    items: PanelItem[];
} | {
    ok: false;
    error: string;
};
export declare function validateMenuConfig(rawMenu: unknown): {
    ok: true;
    menu: MenuConfig;
} | {
    ok: false;
    error: string;
};
/** 一次性上下文指南（供 Dock 按钮唤醒与 /panel 斜杠命令共用） */
export declare function buildPanelGuidePrompt(opts: {
    ns: string;
    scope: 'group' | 'c2c';
    peerId: string;
    commands: CommandCatalogEntry[];
    existingPanels?: PanelRecord[];
    panelsFetchNote?: string;
    requirement?: string;
}): string;
export interface PanelToolContext {
    ns: string;
    scope: 'group' | 'c2c';
    peerId: string;
    getApiClient: () => GroupAdminClient | undefined;
    /** 实时校验当前回合是否有权读写本机器人的指令面板/私聊菜单（fail-closed） */
    isAuthorized?: () => boolean;
}
/** 构造可按会话注册一次的 `qq_panel_manage` 工具 */
export declare function createPanelManageTool(env: PanelToolContext): import("@deepseek-ai/dsh-tools").ToolDefinition;
/**
 * 向单个会话的 agentCtx 注册一次 `qq_panel_manage` 工具（不做全局注册、不影响其他会话）。
 * 同时兼容 `agent.ctx` 与 `record.agentCtx`（见 session-manager.ts:2487）。
 */
export declare function ensurePanelToolOnAgent(targets: Array<unknown>, env: PanelToolContext): boolean;
//# sourceMappingURL=panel-manager.d.ts.map