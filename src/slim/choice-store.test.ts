import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { slimChoiceFile, getSlimChoice, setSlimChoice, clearSlimChoice, listSlimChoices } from './choice-store.js'
import { getSlimBinding, markSlimSession, readSlimSessions, slimSessionFile } from './session-store.js'

function withTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-slim-choice-'))
  return { dir, file: slimChoiceFile(dir, { appId: 'app-123' }), cleanup: () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } } }
}

describe('choice-store（单会话工具精简选择）', () => {
  it('文件路径按 appId 分：空 appId ⇒ 空串（fail-closed）', () => {
    expect(slimChoiceFile('/root', { appId: 'app-123' }).split(String.fromCharCode(92)).join('/')).toContain('.qqbot/slim-choices/app-123.json')
    expect(slimChoiceFile('/root', {})).toBe('')
    expect(slimChoiceFile('/root', { appId: 'a/b' }).split(String.fromCharCode(92)).join('/')).toContain('slim-choices/a_b.json')
  })

  it('没记录 ⇒ undefined；写一笔 ⇒ 读得到；再写另一会话会合并（不覆盖）', () => {
    const t = withTemp()
    try {
      expect(getSlimChoice(t.file, 'k1')).toBeUndefined()
      expect(setSlimChoice(t.file, 'k1', { enabled: true, tone: 'cute', toneScope: 'full', injectBaseTone: false })).toBe(true)
      expect(getSlimChoice(t.file, 'k1')).toEqual({ enabled: true, tone: 'cute', toneScope: 'full', injectBaseTone: false })
      expect(setSlimChoice(t.file, 'k2', { enabled: false, tone: 'queen', toneScope: 'guidance', injectBaseTone: true })).toBe(true)
      expect(Object.keys(listSlimChoices(t.file)).sort()).toEqual(['k1', 'k2'])
    } finally { t.cleanup() }
  })

  it('非法 tone/scope 归一化；clear 后恢复跟随全局', () => {
    const t = withTemp()
    try {
      setSlimChoice(t.file, 'k1', { enabled: true, tone: 'nope' as never, toneScope: 'x' as never, injectBaseTone: true })
      expect(getSlimChoice(t.file, 'k1')).toMatchObject({ tone: 'minimal', toneScope: 'guidance' })
      expect(clearSlimChoice(t.file, 'k1')).toBe(true)
      expect(getSlimChoice(t.file, 'k1')).toBeUndefined()
      expect(clearSlimChoice(t.file, 'k1')).toBe(true) // 幂等
    } finally { t.cleanup() }
  })

  it('文件损坏 ⇒ setSlimChoice 拒写且原文件一字不改', () => {
    const t = withTemp()
    try {
      mkdirSync(join(t.dir, '.qqbot', 'slim-choices'), { recursive: true }); writeFileSync(t.file, '{broken', 'utf8')
      expect(setSlimChoice(t.file, 'k1', { enabled: true, tone: 'cute', toneScope: 'guidance', injectBaseTone: true })).toBe(false)
      expect(readFileSync(t.file, 'utf8')).toBe('{broken')
    } finally { t.cleanup() }
  })
})

describe('session-store 绑定（tone 快照）', () => {
  it('mark 带 tone 快照 ⇒ getSlimBinding 读回；旧 {at} 记录 ⇒ 默认 minimal', () => {
    const t = withTemp()
    try {
      const file = slimSessionFile(t.dir)
      expect(markSlimSession(file, 's1', { tone: 'butler', toneScope: 'full', injectBaseTone: false })).toBe(true)
      expect(getSlimBinding(file, 's1')).toMatchObject({ tone: 'butler', toneScope: 'full', injectBaseTone: false })
      expect(getSlimBinding(file, 'nope')).toBeUndefined()
      // 旧 POC 记录只有 { at }
      writeFileSync(file, JSON.stringify({ s2: { at: 123 } }), 'utf8')
      expect(getSlimBinding(file, 's2')).toMatchObject({ tone: 'minimal', toneScope: 'guidance', injectBaseTone: true, createdAt: 123 })
    } finally { t.cleanup() }
  })
})