/**
 * 6 档性格包汇总 + 文案解析（缺项一律回落 minimal）。
 */
import type { SlimTone, SlimToneScope, TonePack, ToolCopy } from '../types.js';
export declare const TONE_PACKS: Readonly<Record<SlimTone, TonePack>>;
export declare const SLIM_TONE_IDS: readonly SlimTone[];
export declare function isSlimTone(v: unknown): v is SlimTone;
/**
 * 取某工具的文案。
 * - `toneScope === 'guidance'`：params 固定取 minimal（最高调用精度），description / guidance 取所选性格
 * - `toneScope === 'full'`：description / params / guidance 全套取所选性格
 * - 缺项一律回落 minimal
 */
export declare function resolveToolCopy(tone: SlimTone, toneScope: SlimToneScope, name: string): ToolCopy | undefined;
/**
 * full 模式：参数说明按**字段**合并（own 优先，缺的回落 minimal）。
 * 单独导出便于用受控夹具验证「缺键回落」（避免退回整对象覆盖时测试仍绿）。
 */
export declare function mergeParamDocs(base?: Readonly<Record<string, string>>, own?: Readonly<Record<string, string>>): Record<string, string> | undefined;
/** L2 独立 section 文案（缺项回落 minimal） */
export declare function resolveSectionText(tone: SlimTone, sectionName: string): string | undefined;
/** L3 性格底色段（minimal 不注入） */
export declare function resolveBaseSection(tone: SlimTone): string | undefined;
//# sourceMappingURL=index.d.ts.map