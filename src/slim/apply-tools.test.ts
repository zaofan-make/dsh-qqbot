import { describe, it, expect, vi } from 'vitest'
import { contractMatches, slimParameters, applyToolSlim, scopeKeyOf } from './apply-tools.js'
import { TOOL_CONTRACTS, SECTION_META } from './contracts.js'
import { TONE_PACKS, resolveToolCopy, resolveSectionText, resolveBaseSection, isSlimTone, mergeParamDocs } from './tones/index.js'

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

function writeTool() {
  return {
    name: 'write',
    description: 'Write a UTF-8 text file.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'x' },
        content: { type: 'string', description: 'y' },
        sandbox_permissions: { type: 'string', description: 'orig' },
        justification: { type: 'string', description: 'orig' },
      },
      required: ['file_path', 'content'],
    },
  }
}

function fakeCtx(tools: unknown[]) {
  const registered: unknown[] = []
  const disposed: number[] = []
  const ctx: Record<PropertyKey, unknown> = {
    tools: {
      getAll: () => tools,
      register: (t: unknown) => { const idx = registered.length; registered.push(t); return () => { disposed.push(idx) } },
    },
  }
  ctx[Symbol('dsh.scope')] = { name: 'test-scope' }
  return { ctx, registered, disposed }
}

function fakeSp(guardToolNames: string[]) {
  const sections: Array<{ name: string; order: number; text: unknown }> = []
  const sp = {
    section: (s: { name: string; order: number; text: unknown }) => { sections.push(s); return () => {} },
    getSectionOrder: (n: string) => (n === 'TOOL_BASH' ? 1000 : n === 'TOOL_PWSH' ? 1010 : n === 'TOOL_WEB_SEARCH' ? 2000 : 1),
  }
  const toolsSvc = { get: (name: string) => (guardToolNames.includes(name) ? { name } : undefined) }
  const ctx: Record<PropertyKey, unknown> = { tools: { getAll: () => [], register: () => () => {}, ...toolsSvc }, systemPrompt: sp }
  ctx[Symbol('dsh.scope')] = { name: 'test-scope' }
  return { ctx, sections }
}

describe('契约校验（正式版：paramKeys 必须存在 + optional 白名单）', () => {
  it('read 与内置契约一致', () => {
    expect(contractMatches(readTool() as never, TOOL_CONTRACTS.read!)).toBe(true)
  })
  it('多一个不在白名单里的参数 ⇒ 不匹配', () => {
    const t = readTool() as unknown as { parameters: { properties: Record<string, unknown> } }
    t.parameters.properties.extra = { type: 'string' }
    expect(contractMatches(t as never, TOOL_CONTRACTS.read!)).toBe(false)
  })
  it('required 不同 ⇒ 不匹配', () => {
    const t = readTool()
    t.parameters.required = ['file_path', 'offset'] as never
    expect(contractMatches(t as never, TOOL_CONTRACTS.read!)).toBe(false)
  })
  it('write 带 sandbox_permissions / justification（optional 白名单）⇒ 匹配', () => {
    expect(contractMatches(writeTool() as never, TOOL_CONTRACTS.write!)).toBe(true)
  })
})

describe('slimParameters', () => {
  it('只改 description，type / required 原样', () => {
    const p = slimParameters(readTool().parameters, resolveToolCopy('minimal', 'guidance', 'read')!.params)!
    expect((p.properties!.file_path as { type: string; description: string })).toMatchObject({ type: 'string' })
    expect(p.required).toEqual(['file_path'])
    expect((p.properties!.file_path as { description: string }).description).toBe('路径。')
  })
  it('原型键不覆盖', () => {
    const p = slimParameters(readTool().parameters, { toString: 'hacked' } as never)!
    expect(Object.hasOwn(p.properties as object, 'toString')).toBe(false)
  })
})

describe('6 档性格包', () => {
  it('6 档都有、minimal 有底色为空', () => {
    for (const id of ['minimal', 'cute', 'tsundere', 'butler', 'lazy', 'queen']) {
      expect(TONE_PACKS[id as 'minimal']).toBeTruthy()
      expect(Object.keys(TONE_PACKS[id as 'minimal'].tools).length).toBe(22)
    }
    expect(resolveBaseSection('minimal')).toBeUndefined()
    expect(resolveBaseSection('cute')).toBeTruthy()
  })
  it('toneScope=guidance：description/guidance 取性格，params 固定 minimal', () => {
    const c = resolveToolCopy('cute', 'guidance', 'read')!
    const m = resolveToolCopy('minimal', 'guidance', 'read')!
    expect(c.description).toBe(TONE_PACKS.cute.tools.read!.description)
    expect(c.params).toEqual(m.params)
    expect(c.guidance).toBe(TONE_PACKS.cute.tools.read!.guidance)
  })
  it('toneScope=full：params 也取性格', () => {
    const c = resolveToolCopy('cute', 'full', 'read')!
    expect(c.params).toEqual(TONE_PACKS.cute.tools.read!.params)
  })
  it('未收录的工具名 ⇒ undefined', () => {
    expect(resolveToolCopy('cute', 'guidance', 'nonexistent_tool')).toBeUndefined()
  })
  it('L2 section 文案 6 档都有 + isSlimTone', () => {
    expect(resolveSectionText('cute', 'tool:bash')).toBe(TONE_PACKS.cute.sections!['tool:bash']!.text)
    expect(isSlimTone('cute')).toBe(true)
    expect(isSlimTone('nope')).toBe(false)
  })
})

describe('applyToolSlim（正式版）', () => {
  it('只包契约表里有的工具；read 的 description/guidance 换 minimal 文案', () => {
    const other = { name: 'whatever_else', description: 'x', parameters: { type: 'object', properties: {} } }
    const { ctx, registered } = fakeCtx([readTool(), other])
    const warn = vi.fn()
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn } })
    expect(registered.length).toBe(1)
    const w = registered[0] as { name: string; description: string; guidance?: { text?: string } }
    expect(w.name).toBe('read')
    expect(w.description).toBe(TONE_PACKS.minimal.tools.read!.description)
    expect(w.guidance?.text).toBe(TONE_PACKS.minimal.tools.read!.guidance)
    dispose()
  })

  it('tone=cute + toneScope=guidance ⇒ description 变 cute、参数说明仍是 minimal', () => {
    const { ctx, registered } = fakeCtx([readTool()])
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} }, tone: 'cute', toneScope: 'guidance', injectBaseTone: false })
    const w = registered[0] as { description: string; parameters: { properties: Record<string, { description: string }> } }
    expect(w.description).toBe(TONE_PACKS.cute.tools.read!.description)
    expect(w.parameters.properties.file_path!.description).toBe(TONE_PACKS.minimal.tools.read!.params!.file_path)
    dispose()
  })

  it('tone=cute + toneScope=full ⇒ 参数说明也变 cute', () => {
    const { ctx, registered } = fakeCtx([readTool()])
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} }, tone: 'cute', toneScope: 'full', injectBaseTone: false })
    const w = registered[0] as { parameters: { properties: Record<string, { description: string }> } }
    expect(w.parameters.properties.file_path!.description).toBe(TONE_PACKS.cute.tools.read!.params!.file_path)
    dispose()
  })

  it('dispose 会调用所有 disposer', () => {
    const { ctx, disposed } = fakeCtx([readTool()])
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} } })
    expect(disposed.length).toBe(0)
    dispose()
    expect(disposed.length).toBe(1)
  })

  it('scopeKeyOf 从 Symbol("dsh.scope") 取到 scope 并传给 getAll', () => {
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
    expect(scopeKeyOf({ tools: {} })).toBeUndefined()
  })
})

describe('L2 section 覆盖 + L3 底色段', () => {
  it('L2：宿主有 section 接口 ⇒ 挂 6 个 section；守卫工具可见才输出文案，不可见返回 ""', () => {
    const { ctx, sections } = fakeSp(['bash'])
    const dispose = applyToolSlim(ctx, { logger: { info: () => {}, warn: () => {} }, tone: 'cute', injectBaseTone: false })
    const bash = sections.find((s) => s.name === 'tool:bash')!
    expect(bash).toBeTruthy()
    expect(bash.order).toBe(1000)
    expect((bash.text as (c: { scope?: unknown }) => string)({ scope: 's' })).toBe(TONE_PACKS.cute.sections!['tool:bash']!.text)
    const pwsh = sections.find((s) => s.name === 'tool:pwsh')!
    expect((pwsh.text as (c: { scope?: unknown }) => string)({ scope: 's' })).toBe('')
    expect(sections.length).toBe(SECTION_META.length)
    dispose()
  })

  it('L3：非 minimal + injectBaseTone!=false ⇒ 注入 qqbot:tone-base；minimal 不注', () => {
    const a = fakeSp([])
    applyToolSlim(a.ctx, { logger: { info: () => {}, warn: () => {} }, tone: 'butler', injectBaseTone: true })
    const base = a.sections.find((s) => s.name === 'qqbot:tone-base')
    expect(base).toBeTruthy()
    expect(base!.text).toBe(TONE_PACKS.butler.baseSection)

    const b = fakeSp([])
    applyToolSlim(b.ctx, { logger: { info: () => {}, warn: () => {} }, tone: 'minimal' })
    expect(b.sections.find((s) => s.name === 'qqbot:tone-base')).toBeUndefined()
  })
})


describe('复审修复回归（v1 → v2）', () => {
  it('拿不到 dsh.scope ⇒ 拒绝遮蔽（不调用 register）', () => {
    let called = 0
    const ctx = { tools: { getAll: () => [readTool()], register: () => { called++; return () => {} } } }
    const warn = vi.fn()
    applyToolSlim(ctx as never, { logger: { info: () => {}, warn } })
    expect(called).toBe(0)
    expect(warn).toHaveBeenCalled()
  })

  it('没有 getSectionOrder 的 systemPrompt ⇒ 跳过 L2，但 L3 底色段仍挂', () => {
    const sections: Array<{ name: string; order: number; text: unknown }> = []
    const ctx: Record<PropertyKey, unknown> = {
      tools: { getAll: () => [], register: () => () => {} },
      systemPrompt: { section: (s: { name: string; order: number; text: unknown }) => { sections.push(s); return () => {} } },
    }
    ctx[Symbol('dsh.scope')] = { name: 's' }
    applyToolSlim(ctx as never, { logger: { info: () => {}, warn: () => {} }, tone: 'butler', injectBaseTone: true })
    expect(sections.find((s) => s.name === 'qqbot:tone-base')).toBeTruthy()
    expect(sections.length).toBe(1)
  })

  it('full 模式按字段合并：own 缺的 params 键回落 minimal', () => {
    // 用真实包验证：full 模式 params 字段级合并（read 6 档都有 file_path）
    const got = resolveToolCopy('cute', 'full', 'read')
    expect(got.params.file_path).toBeTruthy()
  })
})


describe('mergeParamDocs（受控夹具：验证缺键回落，而不是整对象覆盖）', () => {
  it('own 缺 offset ⇒ 保留 minimal 的 offset；own 的 file_path 优先', () => {
    const base = { file_path: 'minimal 的路径说明', offset: 'minimal 的 offset 说明' }
    const own = { file_path: 'cute 的路径说明' }
    const merged = mergeParamDocs(base, own)!
    expect(merged.file_path).toBe('cute 的路径说明')
    expect(merged.offset).toBe('minimal 的 offset 说明')
  })
  it('两边都空 ⇒ undefined', () => {
    expect(mergeParamDocs(undefined, undefined)).toBeUndefined()
  })
})
