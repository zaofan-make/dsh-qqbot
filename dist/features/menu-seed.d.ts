import type { ApiResult, MenuConfig, MenuItem, MenuResponse } from '../api/group-admin.js';
import type { Logger } from '../types.js';
export declare const SEED_SWITCH_NO_WAKE = "no_wake";
export declare const SEED_SWITCH_WEB_SEARCH = "web_search";
export declare const DEFAULT_C2C_MENU_SWITCHES: ReadonlyArray<MenuItem>;
export interface MenuSeedRecord {
    version: 1;
    status: 'seeded' | 'already-present' | 'full';
    seededAt: string;
    addedIds?: string[];
    existingCount?: number;
}
export type MenuSeedOutcome = {
    outcome: 'already-seeded-local';
} | {
    outcome: 'already-present';
    existingCount: number;
} | {
    outcome: 'full';
    existingCount: number;
} | {
    outcome: 'seeded';
    addedIds: string[];
    existingCount: number;
} | {
    outcome: 'skipped';
    reason: string;
} | {
    outcome: 'get-failed';
    reason: string;
} | {
    outcome: 'put-failed';
    reason: string;
};
export interface MenuSeedApiLike {
    getMenu(): Promise<ApiResult<MenuResponse>>;
    updateMenu(menu: MenuConfig): Promise<ApiResult<{
        version?: number;
    }>>;
}
export interface MaybeSeedMenuOpts {
    appId: string;
    dataRoot: string;
    api?: MenuSeedApiLike;
    logger?: Logger;
    isDisposed?: () => boolean;
    /** 可选：确认当前运行实例已实际装载支持 `no_wake` 的入站扩展；返回 false 时跳过铺设且不写完成标记 */
    isConsumerReady?: () => boolean;
}
/**
 * 在机器人连接成功（`ready`）时调用：按 `appId` 单飞防并发，永不抛异常。
 */
export declare function maybeSeedDefaultPrivateMenu(opts: MaybeSeedMenuOpts): Promise<MenuSeedOutcome>;
//# sourceMappingURL=menu-seed.d.ts.map