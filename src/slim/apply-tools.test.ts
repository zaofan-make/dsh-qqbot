import { describe, it, expect, vi } from 'vitest'
import { contractMatches, slimParameters, applyToolSlim } from './apply-tools.js'
import { SLIM_TABLE } from './slim-table.js'

function readTool() {
  return {
    name: 'read',
    description: 'Read a UTF-8 text file and return line-numbered content.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to read, resolved by the filesystem backend.' },
        offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
        limit: { type: 'number', description: 'Maximum number of lines to return. Defaults to 2000.' },
      },
      required: ['file_path'],
    },
    guidance: { order: 'TOOL_READ', text: 'Use the read tool — not shell commands like cat.' },
    execute: async () => ({}),
  }
}

function fakeCtx(tools: unknown[]) {
  const registered: unknown[] = []
  const disposed: number[] = []
  const ctx = {
    tools: {
      getAll: () => tools,
      register: (t: unknown) => { registered.push(t); return () => { disposed.push(registered.length - 1) } },
    },
  }
  return { ctx, registered, disposed }
}

describe('slim table (POC: read)', () => {
  it('contractMatches: 与宿主 read 的参数结构一致', () => {
    expect(contractMatches(readTool() as never, SLIM_TABLE.read.contract)).toBe(true)
  })

  it('contractMatches: 宿主多一个参数 ⇒ 不匹配（回退原版）', () => {
    const t = readTool() as never as { parameters: { properties: Record<string, unknown> } }
    t.parameters.properties.extra = { type: 'string' }
    expect(contractMatches(t as never, SLIM_TABLE.read.contract)).toBe(false)
  })

  it('contractMatches: required 不同 ⇒ 不匹配', () => {
    const t = readTool()
    t.parameters.required = ['file_path', 'offset'] as never
    expect(contractMatches(t as never, SLIM_TABLE.read.contract)).toBe(false)
  })

  it('slimParameters: 只改 description，type/required 原样', () => {
    const p = slimParameters(readTool().parameters, SLIM_TABLE.read.params)!
    expect(p.properties!.file_path).toMatchObject({ type: 'string', description: '文件路径。' })
    expect(p.required).toEqual(['file_path'])
  })

  it('applyToolSlim: 只包 SLIM_TABLE 里有的工具（不复活其它工具）', () => {
    const other = { name: 'whatever_else', description: 'x', parameters: { type: 'object', properties: {} } }
    const { ctx, registered } = fakeCtx([readTool(), other])
    const warn = vi.fn()
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn } })
    expect(registered.length).toBe(1)
    const w = registered[0] as { name: string; description: string; guidance?: { text?: string } }
    expect(w.name).toBe('read')
    expect(w.description).toBe(SLIM_TABLE.read.description)
    expect(w.guidance?.text).toBe(SLIM_TABLE.read.guidance)
    dispose()
  })

  it('applyToolSlim: 契约不匹配 ⇒ 跳过 + warn', () => {
    const t = readTool()
    t.parameters.properties.extra = { type: 'string' } as never
    const { ctx, registered } = fakeCtx([t])
    const warn = vi.fn()
    applyToolSlim(ctx, { logger: { info: () => {}, warn } })
    expect(registered.length).toBe(0)
    expect(warn).toHaveBeenCalled()
  })

  it('applyToolSlim: dispose 会调用所有 disposer', () => {
    const { ctx, disposed } = fakeCtx([readTool()])
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    dispose()
    expect(disposed.length).toBe(1)
  })
})
