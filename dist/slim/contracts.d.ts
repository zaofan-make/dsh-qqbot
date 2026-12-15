/**
 * 基础工具结构契约（唯一真源）。
 *
 * 依据本机 DSH 0.3.0-rc.2 的真实 `ToolDefinition.parameters`（会话 request/header 抓取）：
 *   - write / edit / apply_patch 在开了 sandbox 时多出 `sandbox_permissions` + `justification`
 *   - pwsh / bash 多出 timeoutMs / workdir / run_in_background / sandbox_permissions / justification
 *   - subagent 本机只有 description,name,prompt（没有 provider/model/reasoning_effort）
 * 所以契约只硬性要求「核心 key 必须存在 + 必须 required」，额外 key 用 optional 白名单（不限 = 不检查）。
 */
import type { ContractSpec } from './types.js';
export declare const TOOL_CONTRACTS: Readonly<Record<string, ContractSpec>>;
/** L2 独立 systemPrompt.section 的元数据（宿主 section 名 → orderKey / 守卫工具） */
export declare const SECTION_META: ReadonlyArray<{
    sectionName: string;
    orderKey: string;
    guardTools: readonly string[];
}>;
//# sourceMappingURL=contracts.d.ts.map