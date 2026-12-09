/** 当前挂载代次 */
export declare function builtinMountGen(): number;
/**
 * 递增挂载代次 —— 工具目录/可见性发生**外部变化**时调用，让所有 agentCtx 的挂载缓存失效。
 * 调用点：`reloadAllChannelTools()`（`/tools-reload`、`tools_reload`）、示例覆盖铺设完成。
 */
export declare function bumpBuiltinMountGen(): void;
//# sourceMappingURL=mount-gen.d.ts.map