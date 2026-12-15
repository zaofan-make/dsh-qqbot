import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { isSlimSession, markSlimSession, readSlimSessions, slimSessionFile } from './session-store.js'

function withTemp(): { root: string; file: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'slim-store-'))
  return { root, file: slimSessionFile(root), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe('slim 会话级持久化建档', () => {
  it('mark 后 isSlimSession 为 true；表里含 at', () => {
    const t = withTemp()
    try {
      expect(isSlimSession(t.file, 'sid-1')).toBe(false)
      expect(markSlimSession(t.file, 'sid-1')).toBe(true)
      expect(isSlimSession(t.file, 'sid-1')).toBe(true)
      expect(typeof readSlimSessions(t.file)['sid-1']?.at).toBe('number')
    } finally { t.cleanup() }
  })

  it('文件不存在 ⇒ 空表 / false（不误挂）', () => {
    const t = withTemp()
    try {
      expect(readSlimSessions(t.file)).toEqual({})
      expect(isSlimSession(t.file, 'sid-x')).toBe(false)
    } finally { t.cleanup() }
  })

  it('文件损坏 ⇒ 空表 / false（宁可不挂）', () => {
    const t = withTemp()
    try {
      mkdirSync(dirname(t.file), { recursive: true })
      writeFileSync(t.file, '{ not json', 'utf8')
      expect(readSlimSessions(t.file)).toEqual({})
      expect(isSlimSession(t.file, 'sid-x')).toBe(false)
    } finally { t.cleanup() }
  })

  it('空 sessionId 不建档', () => {
    const t = withTemp()
    try {
      expect(markSlimSession(t.file, '')).toBe(false)
      expect(isSlimSession(t.file, '')).toBe(false)
    } finally { t.cleanup() }
  })
})
