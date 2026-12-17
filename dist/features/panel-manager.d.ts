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
/** 校验 listPanels 返回体是否为有效列表（显式 records 数组，或 records 缺失且 is_end: true；拦截损坏的非数组 records 或空白 HTTP 200 {}） */
export declare function isValidPanelListResult(r: {
    ok?: boolean;
    data?: {
        records?: unknown;
        is_end?: unknown;
        next_cursor?: unknown;
    };
} | null | undefined): r is {
    ok: true;
    data: {
        records?: PanelRecord[];
        is_end?: boolean;
        next_cursor?: string;
    };
};
export interface PanelToolContext {
    ns: string;
    scope: 'group' | 'c2c';
    peerId: string;
    getApiClient: () => GroupAdminClient | undefined;
    /** 实时校验当前回合是否有权读写本机器人的指令面板/私聊菜单（fail-closed） */
    isAuthorized?: () => boolean;
    /** 兼容旧调用方：校验 5 分钟滑动租约是否仍有效 */
    isLeaseActive?: () => boolean;
    /** 兼容旧调用方：每次有效调用完成后重置 5 分钟空闲计时器 */
    touchLease?: () => void;
    /** 进入工具调用时获取并锁定当前租约代次（>0 表示有效并记入在途计数；0 表示已过期拒绝） */
    enterLeaseCall?: () => number;
    /** 离开工具调用时释放指定代次的在途计数，并在 shouldExtend=true 时仅续期同一代次租约 */
    leaveLeaseCall?: (gen: number, shouldExtend: boolean) => void;
}
/** 构造可按会话注册一次的 `qq_panel_manage` 工具 */
export declare function createPanelManageTool(env: PanelToolContext): import("@deepseek-ai/dsh-tools").ToolDefinition;
/**
 * 向单个会话的 agentCtx 注册一次 `qq_panel_manage` 工具（不做全局注册、不影响其他会话）。
 * 同时兼容 `agent.ctx` 与 `record.agentCtx`（见 session-manager.ts:2487）。
 */
export declare function ensurePanelToolOnAgent(targets: Array<unknown>, env: PanelToolContext): boolean;
//# sourceMappingURL=panel-manager.d.ts.map