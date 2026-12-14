/**
 * 工具提示词精简表（需求 A · POC 阶段：先只收 read 一个）。
 *
 * 设计稿：`工具指导精简与单会话守则-设计稿.md` §1
 *
 * - 只改「文案」：tool.description / parameters.properties[*].description / guidance
 * - 绝不改结构：字段名、type、required、enum 一个都不动
 * - `contract` 是宿主当前 `ToolDefinition.parameters` 的**结构快照**；
 *   对不上就说明宿主升级改了参数 ⇒ 该工具回退原版（+ warn），其余工具继续。
 */

export interface ContractSpec {
  /** 参数顶层 key（排序后比对） */
  paramKeys: string[]
  /** required 列表（排序后比对） */
  required: string[]
}

export interface SlimEntry {
  /** 精简后的工具 description */
  description: string
  /** 精简后的字段 description（只覆盖存在的字段） */
  params?: Record<string, string>
  /** 精简后的 guidance（省略 ⇒ 原 guidance 自动消失） */
  guidance?: string
  /** 契约快照（用于校验） */
  contract: ContractSpec
}

/** key = 工具名 */
export const SLIM_TABLE: Record<string, SlimEntry> = {
  read: {
    description: '读文本文件，返回带行号的内容。',
    params: {
      file_path: '文件路径。',
      offset: '起始行（1 基，默认 1）。',
      limit: '最多读几行（默认 2000）。',
    },
    guidance: '读文件用 read（不要用 cat/head/tail）。',
    contract: { paramKeys: ['file_path', 'offset', 'limit'], required: ['file_path'] },
  },
}
