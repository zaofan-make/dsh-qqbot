import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { isSlimSession, markSlimSession, readSlimSessions, readSlimBinding, slimSessionFile, slimLegacySessionFile } from './session-store.js'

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
      expect(typeof readSlimSessions(t.file)['sid-1']?.createdAt).toBe('number')
      expect(readSlimSessions(t.file)['sid-1']?.tone).toBe('minimal')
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

describe('slim 复审修：读失败不覆盖原文件（三态读）', () => {
  it('文件损坏（非法 JSON）⇒ markSlimSession 返回 false，原文件内容一字不改', () => {
    const t = withTemp()
    try {
      mkdirSync(dirname(t.file), { recursive: true })
      writeFileSync(t.file, '{ not json', 'utf8')
      expect(markSlimSession(t.file, 'sid-new')).toBe(false)
      expect(readFileSync(t.file, 'utf8')).toBe('{ not json')
    } finally { t.cleanup() }
  })

  it('读盘失败（该路径是个目录）⇒ markSlimSession 返回 false，不动它', () => {
    const t = withTemp()
    try {
      mkdirSync(t.file, { recursive: true })
      expect(markSlimSession(t.file, 'sid-new')).toBe(false)
      expect(statSync(t.file).isDirectory()).toBe(true)
    } finally { t.cleanup() }
  })
})

describe('复审修复回归：按实例分文件 / legacy 回退 / 三态读', () => {
  it('slimSessionFile 按 inst 分文件；无 inst 回老单文件', () => {
    const a = slimSessionFile('/root', { appId: 'app-1' }).split(String.fromCharCode(92)).join('/')
    const b = slimSessionFile('/root', { ns: 'im-qqbot-x' }).split(String.fromCharCode(92)).join('/')
    expect(a).toContain('.qqbot/tool-slim-sessions/app-1.json')
    expect(b).toContain('.qqbot/tool-slim-sessions/im-qqbot-x.json')
    expect(slimSessionFile('/root').split(String.fromCharCode(92)).join('/')).toContain('.qqbot/tool-slim-sessions.json')
  })
})


describe('sessionKey 快照（resumeHostAgent 还原预设用）', () => {
  it('markSlimSession 存 sessionKey ⇒ readSlimBinding found 带回它', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-slim-sk-'))
    try {
      const file = slimSessionFile(dir, { appId: 'app-sk' })
      expect(markSlimSession(file, 'sess-sk', { tone: 'cute', toneScope: 'full', injectBaseTone: true, sessionKey: 'qqbot:app-sk:group:peer1' })).toBe(true)
      const r = readSlimBinding(file, 'sess-sk')
      expect(r.status).toBe('found')
      if (r.status === 'found') expect(r.binding.sessionKey).toBe('qqbot:app-sk:group:peer1')
    } finally { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  })

  it('allowLegacy=false ⇒ 不查老共享单文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-slim-sk2-'))
    try {
      const legacy = slimLegacySessionFile(dir)
      mkdirSync(join(dir, '.qqbot'), { recursive: true })
      writeFileSync(legacy, JSON.stringify({ 'sess-old': { tone: 'butler', createdAt: 1 } }), 'utf8')
      const file = slimSessionFile(dir, { appId: 'app-sk2' })
      expect(readSlimBinding(file, 'sess-old', legacy).status).toBe('found')   // 传了 legacyFile ⇒ 可回退
      expect(readSlimBinding(file, 'sess-old', undefined).status).toBe('missing') // 只查分实例文件 ⇒ 不命中
    } finally { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  })
})
