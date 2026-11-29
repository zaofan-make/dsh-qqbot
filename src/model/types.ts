/**
 * 模型路由层类型定义
 */

/**
 * 思考强度（2026-11-08 主人要求）。
 * 取值以宿主实际支持的为准：deepseek 适配器是 `off | low | high | max`，
 * 其它 provider/模型可能有自己的档位；这里只透传，不做白名单限制。
 */
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'max' | (string & {});

// ⚠️ 2026-11-28：原来的 `DEFAULT_REASONING_EFFORT = 'medium'` **已删除，不要再加回来**。
//
// 它当初的动机是真的：宿主只认 `agentOptions = { provider, model, reasoningEffort }`，
// 缺 reasoningEffort 时适配器会显式下发 `thinking: { type: 'disabled' }`（不是"用模型默认"），
// 于是本地 27B 完全不做判断，把 reply_gate 当成"开口开关"连传 `reply:false`，整轮被取消。
//
// 但"缺档就补一个固定值"是错的：
//   ① **不同 provider/模型支持的档位不一样** —— 实测
//      `provider "opencode" model "deepseek-v4.1-flash" does not support reasoning effort "medium"`，
//      整个回合直接「本轮运行失败」；
//   ② 那个兜底自己的 fallback 列表是 `['off','low','high','max']`，**里面根本没有 medium**；
//   ③ 宿主没有"某模型支持哪些档"的查询接口（`llm.reasoningEfforts()` 是全局的），**猜不出来**。
//
// 现在的口径：**不自动补**。要让模型真的思考，就在模型路由里显式写 `effort`
// （面板「推理等级」/ `/bot-model` 都能设），那条路径一路透传、不受影响。
// 宁可"按宿主默认走（可能没思考）"，也不要"塞一个它会报错的值"。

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
  // ⚠️ **不要**指望从 `llm.listModels()` 的返回里拿「这个模型支持哪些思考档位」——
  //   门面的 `listModels` 会用**白名单对象重建**每个条目（只留 provider/id/name/
  //   inputModalities/badge…），适配器多给的字段一律到不了调用方。
  //   （1.13.38 第一稿就栽在这上面：以为有 `reasoningEfforts`，改完等于没改。）
  //   要档位就调 `llm.resolveModelInfo(provider, model)` → `reasoning.efforts[].id`，
  //   见 `ModelResolver.withEffort` / `loadEffortCaps`。
}
