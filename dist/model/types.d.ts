/**
 * 模型路由层类型定义
 */
/**
 * 思考强度（2026-11-08 主人要求）。
 * 取值以宿主实际支持的为准：deepseek 适配器是 `off | low | high | max`，
 * 其它 provider/模型可能有自己的档位；这里只透传，不做白名单限制。
 */
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'max' | (string & {});
/** 模型路由 */
export interface ModelRoute {
    provider: string;
    model: string;
    effort?: string;
    /**
     * 「这次**明确要求清空**档位」—— 区别于"没指定"。
     *
     * 为什么必须有这个标记（CodeRabbit 2026-11-29 · Minor）：
     *   `applyModelRoute` 里 `route.effort ?? cur?.reasoningEffort` 会把**宿主当前**的档位捞回来，
     *   再叠上 `select` 的"相同即 no-op" ⇒ 一旦宿主里存着个不被支持的档位，
     *   光把它"清洗成 undefined"是**清不掉**的（三层复合，永久卡住）。
     *   有了这个标记，`applyModelRoute` 才知道该 `delete` 而不是"沿用"。
     */
    effortCleared?: boolean;
}
/** 模型信息条目 */
export interface ModelEntry {
    provider: string;
    id: string;
    name?: string;
}
//# sourceMappingURL=types.d.ts.map