import { describe, it, expect, vi } from 'vitest'
import { contractMatches, slimParameters, applyToolSlim, scopeKeyOf } from './apply-tools.js'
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
      register: (t: unknown) => { const idx = registered.length; registered.push(t); return () => { disposed.push(idx) } },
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

describe('slim POC 复审补测', () => {
  it('constructor 这类原型属性名不会命中 SLIM_TABLE，也不影响后面的 read', () => {
    const ctorTool = { name: 'constructor', description: 'x', parameters: { type: 'object', properties: {} } }
    const { ctx, registered } = fakeCtx([ctorTool, readTool()])
    applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    expect(registered.length).toBe(1)
    expect((registered[0] as { name: string }).name).toBe('read')
  })

  it('省略 guidance ⇒ 包装器不带 guidance 字段（原 guidance 彻底剥离）', () => {
    SLIM_TABLE['__slim_test_tool__'] = {
      description: '测试工具。',
      contract: { paramKeys: ['q'], required: [] },
    }
    try {
      const t = {
        name: '__slim_test_tool__',
        description: 'orig desc',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        guidance: { order: 'TOOL_READ', text: 'orig guidance' },
        execute: async () => ({}),
      }
      const { ctx, registered } = fakeCtx([t])
      applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
      expect(registered.length).toBe(1)
      const w = registered[0] as Record<string, unknown>
      expect('guidance' in w).toBe(false)
      expect(w.description).toBe('测试工具。')
    } finally {
      delete SLIM_TABLE['__slim_test_tool__']
    }
  })

  it('有 origin 链时一路解包到最底层（外层 ExecHostToolRegistry 会再包一次）', () => {
    const base = { ...readTool(), execute: 'base-exec' }
    const mid = { ...base, execute: 'mid-exec', origin: base }
    const tool = { ...base, execute: 'outer-exec', origin: mid }
    const { ctx, registered } = fakeCtx([tool])
    applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    expect(registered.length).toBe(1)
    const w = registered[0] as { execute?: unknown; name?: string }
    expect(w.execute).toBe('base-exec')
    expect(w.name).toBe('read')
  })

  it('prefix 模式下同一工具的多个 host 副本只遮蔽一次（按 base.name 去重）', () => {
    const base = readTool()
    const copy1 = { ...base, name: 'local__read', origin: base }
    const copy2 = { ...base, name: 'remote__read', origin: base }
    const { ctx, registered } = fakeCtx([copy1, copy2])
    applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    expect(registered.length).toBe(1)
    expect((registered[0] as { name: string }).name).toBe('read')
  })

  it('guidance 保留 section / retirement，只换 text', () => {
    const t = {
      ...readTool(),
      guidance: { order: 'TOOL_READ', section: 'tool:read', retirement: 'bye', text: 'orig guidance' },
    }
    const { ctx, registered } = fakeCtx([t])
    applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    const w = registered[0] as { guidance?: Record<string, unknown> }
    expect(w.guidance?.section).toBe('tool:read')
    expect(w.guidance?.retirement).toBe('bye')
    expect(w.guidance?.text).toBe(SLIM_TABLE.read.guidance)
  })
})

describe('slim 反重力 Minor 加固', () => {
  it('包装过的定义带 SLIM_WRAPPED 标记 ⇒ 再扫到直接跳过（防双包）', () => {
    const marked = { ...readTool(), [Symbol.for('im-qqbot.toolSlimWrapped')]: true }
    const { ctx, registered } = fakeCtx([marked])
    applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    expect(registered.length).toBe(0)
  })

  it('原 guidance 没有 order ⇒ 打 warn 且不写 guidance', () => {
    const t = { ...readTool(), guidance: { text: 'no order here' } }
    const { ctx, registered } = fakeCtx([t])
    const warn = vi.fn()
    applyToolSlim(ctx, { logger: { info: () => {}, warn } })
    expect(warn).toHaveBeenCalled()
    expect('guidance' in (registered[0] as Record<string, unknown>)).toBe(false)
  })

  it('slimParameters 只覆盖自有属性（constructor 这类名字不会被写）', () => {
    const p = slimParameters(
      { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
      { constructor: 'HACK' },
    )!
    expect(Object.hasOwn(p.properties!, 'constructor')).toBe(false)
  })
})

describe('slim 真机实测修：getAll 要带 scope', () => {
  it('scopeKeyOf 从 Symbol("dsh.scope") 读到 agent scope，并把它传给 getAll', () => {
    const scopeKey = { name: 'agent-obj' }
    const sym = Symbol('dsh.scope')
    let gotScope: unknown
    const ctx: Record<PropertyKey, unknown> = {
      tools: {
        getAll: (s: unknown) => { gotScope = s; return [readTool()] },
        register: () => () => {},
      },
    }
    ctx[sym] = scopeKey
    applyToolSlim(ctx as never, { logger: { info: () => {}, warn: () => {} } })
    expect(gotScope).toBe(scopeKey)
  })

  it('scopeKeyOf：没有该 symbol ⇒ undefined', () => {
    expect(scopeKeyOf({ tools: {} })).toBeUndefined()
  })
})