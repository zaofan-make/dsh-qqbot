// Unit tests of the configure wire shape and its persistence: the request
// carries the whole account list (this Mac's `system: true` row included), a
// save never freezes the machine display label into a remark, and the retired
// `systemProfile` / `useSystemAccount` / per-account `families` fields are
// ignored rather than resurrected.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { AntigravityRemote, parseConfigureRequest, profileFromStatus, storedAccounts } from '../lib/remote.js'

/** One account as a configure request spells it. */
const profile = (id, extra = {}) => ({
  id,
  displayName: '',
  home: '',
  enabled: true,
  env: {},
  contextWindow: 0,
  visibleModels: [],
  priority: 1,
  weight: 1,
  ...extra,
})

/** One row as the runtime reports it back. */
const row = (id, extra = {}) => ({
  id,
  label: '',
  system: false,
  enabled: true,
  root: undefined,
  home: '',
  env: {},
  homeDir: '',
  geminiDir: '',
  state: 'idle',
  error: undefined,
  cooldowns: [],
  sessions: 0,
  email: undefined,
  contextWindow: 0,
  visibleModels: [],
  priority: 1,
  weight: 1,
  proxyUrl: '',
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  ...extra,
})

const machineRow = (extra = {}) => row('default', {
  label: 'This Mac',
  system: true,
  env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
  contextWindow: 512_000,
  visibleModels: ['claude-opus-5-5'],
  priority: 2,
  weight: 5,
  ...extra,
})

test('a configure request carries the whole account list with the machine row in it', () => {
  const parsed = parseConfigureRequest({
    accounts: [
      profile('default', { system: true, contextWindow: 256_000 }),
      profile('work', { displayName: 'Work' }),
    ],
  })
  assert.equal(parsed.accounts.length, 2)
  assert.equal(parsed.accounts[0].id, 'default')
  assert.equal(parsed.accounts[0].system, true)
  assert.equal(parsed.accounts[0].contextWindow, 256_000)
  assert.equal(parsed.accounts[1].id, 'work')
  assert.equal(parsed.accounts[1].system, undefined, 'a declared account carries no system marker')
  assert.equal(parsed.accounts[1].displayName, 'Work')
})

test('a configure request ignores the retired systemProfile and useSystemAccount fields', () => {
  const parsed = parseConfigureRequest({
    accounts: [profile('work')],
    systemProfile: { env: { HTTPS_PROXY: 'http://p' }, contextWindow: 128_000, visibleModels: ['gemini-4-argon'], priority: 3, weight: 4 },
    useSystemAccount: false,
  })
  assert.equal(Object.hasOwn(parsed, 'systemProfile'), false, 'the retired field is not passed on')
  assert.equal(Object.hasOwn(parsed, 'useSystemAccount'), false, 'the retired switch is not passed on')
  assert.equal(parsed.accounts.length, 1, 'the list is exactly what the page declared')
  assert.equal(parsed.accounts[0].id, 'work')
  assert.equal(parsed.accounts[0].contextWindow, 0, 'the retired profile never edits an account')
})

test('a configure request ignores a retired per-account families gate', () => {
  const parsed = parseConfigureRequest({ accounts: [{ id: 'work', families: ['gemini'] }] })
  assert.equal(Object.hasOwn(parsed.accounts[0], 'families'), false)
  assert.deepEqual(parsed.accounts[0].visibleModels, [], 'families no longer narrows a model list')
  const kept = parseConfigureRequest({ accounts: [{ id: 'work', families: [], visibleModels: ['claude-opus-5-5'] }] })
  assert.deepEqual(kept.accounts[0].visibleModels, ['claude-opus-5-5'])
})

test('a request that touches no account leaves the list alone', () => {
  const parsed = parseConfigureRequest({ contextWindow: 900_000 })
  assert.equal(parsed.accounts, undefined)
  assert.equal(parsed.contextWindow, 900_000)
})

test('stored accounts keep the machine row and never freeze its display label', () => {
  const stored = storedAccounts([
    machineRow(),
    machineRow({ id: 'win-default', label: 'This PC' }),
    row('work', { label: 'Work', home: '/custom/work', contextWindow: 128_000, visibleModels: ['gemini-4-argon'] }),
  ])
  assert.deepEqual(stored.map(entry => [entry.id, entry.system === true]), [['default', true], ['win-default', true], ['work', false]])
  assert.equal(stored[0].displayName, '', 'the default macOS label is not a remark the user chose')
  assert.equal(stored[1].displayName, '', 'the default Windows/Linux label is not a remark the user chose')
  assert.deepEqual(stored[0].visibleModels, ['claude-opus-5-5'])
  assert.equal(stored[2].home, '/custom/work')
  assert.deepEqual(stored[2].visibleModels, ['gemini-4-argon'])
})

test('a renamed machine row round-trips its remark', () => {
  const stored = storedAccounts([machineRow({ label: '公司本机' })])
  assert.equal(stored[0].displayName, '公司本机')
  assert.equal(stored[0].system, true)
  assert.equal(profileFromStatus(machineRow()).system, true)
})

/** Minimal status rows for a runtime stub that echoes the accounts it was given. */
const statusRows = (accounts) => accounts.map(entry => row(entry.id, {
  label: entry.system === true && entry.displayName === '' ? 'This Mac' : entry.displayName,
  system: entry.system === true,
  home: entry.home,
  env: { ...entry.env },
  contextWindow: entry.contextWindow,
  visibleModels: [...entry.visibleModels],
  priority: entry.priority ?? 1,
  weight: entry.weight ?? 1,
}))

/** Status the runtime reports after a patch. */
const statusOf = (accounts) => ({
  state: 'idle', contextWindow: 0, configuredContextWindow: 0, defaultEffort: 'high',
  longDecodeContinuations: 3, models: [], availableModels: [], visibleModels: [], efforts: [],
  liveSessions: 0, activeTurns: 0, accounts: statusRows(accounts),
})

/** A remote over a runtime stub that records the patch and echoes its list. */
const mountRemote = (currentRows) => {
  const ctx = new Context()
  const writes = []
  ctx.provide('settings', { writable: true, update: async (_ns, values) => { writes.push(values) } })
  const patches = []
  const runtime = {
    accounts: () => currentRows,
    configure: (next) => {
      patches.push(next)
      return statusOf(next.accounts ?? currentRows.map(entry => profileFromStatus(entry)))
    },
  }
  return { remote: new AntigravityRemote(ctx, { runtime, settingsNs: 'llm-antigravity-acp' }), patches, writes }
}

test('remote.configure applies and persists the whole list, machine row included', async () => {
  const { remote, patches, writes } = mountRemote([machineRow(), row('work', { label: 'Work' })])
  await remote.configure({
    accounts: [
      profile('default', { system: true, contextWindow: 256_000 }),
      profile('work', { displayName: 'Work' }),
    ],
  })

  assert.deepEqual(patches[0].accounts.map(entry => [entry.id, entry.system === true]), [
    ['default', true],
    ['work', false],
  ], 'the runtime sees the machine row the page declared')
  assert.equal(patches[0].accounts[0].contextWindow, 256_000)

  assert.equal(writes.length, 1)
  const stored = writes[0]
  assert.deepEqual(stored.accounts.map(entry => [entry.id, entry.system === true]), [
    ['default', true],
    ['work', false],
  ], 'the stored profile keeps this Mac login')
  assert.equal(Object.hasOwn(stored, 'systemProfile'), false, 'the retired key is never written again')
  assert.equal(Object.hasOwn(stored, 'useSystemAccount'), false)
  assert.equal(stored.accounts[0].displayName, '', 'the machine display label is not stored as a remark')
})

test('remote.configure stores a list without the machine row when the page removed it', async () => {
  const { remote, patches, writes } = mountRemote([machineRow(), row('work', { label: 'Work' })])
  await remote.configure({ accounts: [profile('work', { displayName: 'Work' })] })

  assert.deepEqual(patches[0].accounts.map(entry => entry.id), ['work'], 'the runtime drops the machine account')
  assert.deepEqual(writes[0].accounts.map(entry => entry.id), ['work'], 'the stored list drops it too')
})

test('remote.configure persists nothing when the request touches no account', async () => {
  const { remote, writes } = mountRemote([machineRow()])
  await remote.configure({ contextWindow: 900_000 })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].accounts, undefined)
  assert.equal(writes[0].contextWindow, 900_000)
})

test('a configure request carries a live degradeAction and rejects unknown levels', () => {
  for (const level of ['observe', 'truncation', 'legacy']) {
    assert.equal(parseConfigureRequest({ degradeAction: level }).degradeAction, level)
  }
  assert.equal(Object.hasOwn(parseConfigureRequest({ contextWindow: 0 }), 'degradeAction'), false, 'an omitted level stays untouched')
  assert.throws(() => parseConfigureRequest({ degradeAction: 'aggressive' }), /Invalid antigravity degradeAction/)
  assert.throws(() => parseConfigureRequest({ degradeAction: 1 }), /Invalid antigravity degradeAction/)
})

test('remote.configure applies and persists degradeAction without touching the account list', async () => {
  const { remote, patches, writes } = mountRemote([machineRow()])
  await remote.configure({ degradeAction: 'observe' })
  assert.deepEqual(patches, [{ degradeAction: 'observe' }])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].degradeAction, 'observe')
  assert.equal(writes[0].accounts, undefined)
})

test('a configure request carries a live engineMode and rejects unknown modes', () => {
  for (const mode of ['bridge', 'native']) {
    assert.equal(parseConfigureRequest({ engineMode: mode }).engineMode, mode)
  }
  assert.equal(Object.hasOwn(parseConfigureRequest({ contextWindow: 0 }), 'engineMode'), false)
  assert.throws(() => parseConfigureRequest({ engineMode: 'hybrid' }), /Invalid antigravity engineMode/)
  assert.throws(() => parseConfigureRequest({ engineMode: true }), /Invalid antigravity engineMode/)
})

test('remote.configure applies and persists engineMode without touching the account list', async () => {
  const { remote, patches, writes } = mountRemote([machineRow()])
  await remote.configure({ engineMode: 'native' })
  assert.deepEqual(patches, [{ engineMode: 'native' }])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].engineMode, 'native')
  assert.equal(writes[0].accounts, undefined)
})

test('a configure request carries a live promptCloak and rejects non-booleans', () => {
  for (const enabled of [false, true]) {
    assert.equal(parseConfigureRequest({ promptCloak: enabled }).promptCloak, enabled)
  }
  assert.equal(Object.hasOwn(parseConfigureRequest({ contextWindow: 0 }), 'promptCloak'), false)
  assert.throws(() => parseConfigureRequest({ promptCloak: 'true' }), /Invalid antigravity promptCloak/)
  assert.throws(() => parseConfigureRequest({ promptCloak: 1 }), /Invalid antigravity promptCloak/)
})

test('remote.configure applies and persists promptCloak without touching the account list', async () => {
  const { remote, patches, writes } = mountRemote([machineRow()])
  await remote.configure({ promptCloak: true })
  assert.deepEqual(patches, [{ promptCloak: true }])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].promptCloak, true)
  assert.equal(writes[0].accounts, undefined)
})

test('a configure request carries a live quotaSource and rejects unknown sources', () => {
  for (const source of ['cli', 'cloudcode']) {
    assert.equal(parseConfigureRequest({ quotaSource: source }).quotaSource, source)
  }
  assert.equal(Object.hasOwn(parseConfigureRequest({ contextWindow: 0 }), 'quotaSource'), false)
  assert.throws(() => parseConfigureRequest({ quotaSource: 'oauth' }), /Invalid antigravity quotaSource/)
  assert.throws(() => parseConfigureRequest({ quotaSource: true }), /Invalid antigravity quotaSource/)
})

test('remote.configure applies and persists quotaSource without touching the account list', async () => {
  const { remote, patches, writes } = mountRemote([machineRow()])
  await remote.configure({ quotaSource: 'cloudcode' })
  assert.deepEqual(patches, [{ quotaSource: 'cloudcode' }])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].quotaSource, 'cloudcode')
  assert.equal(writes[0].accounts, undefined)
})

test('a configure request carries a live quotaSwitchThreshold and rejects out-of-range values', () => {
  for (const pct of [0, 5, 10, 20, 50]) {
    assert.equal(parseConfigureRequest({ quotaSwitchThreshold: pct }).quotaSwitchThreshold, pct)
  }
  assert.equal(Object.hasOwn(parseConfigureRequest({ contextWindow: 0 }), 'quotaSwitchThreshold'), false)
  assert.throws(() => parseConfigureRequest({ quotaSwitchThreshold: -1 }), /Invalid antigravity quotaSwitchThreshold/)
  assert.throws(() => parseConfigureRequest({ quotaSwitchThreshold: 51 }), /Invalid antigravity quotaSwitchThreshold/)
  assert.throws(() => parseConfigureRequest({ quotaSwitchThreshold: 5.5 }), /Invalid antigravity quotaSwitchThreshold/)
  assert.throws(() => parseConfigureRequest({ quotaSwitchThreshold: '5' }), /Invalid antigravity quotaSwitchThreshold/)
})

test('remote.configure applies and persists quotaSwitchThreshold without touching the account list', async () => {
  const { remote, patches, writes } = mountRemote([machineRow()])
  await remote.configure({ quotaSwitchThreshold: 10 })
  assert.deepEqual(patches, [{ quotaSwitchThreshold: 10 }])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].quotaSwitchThreshold, 10)
  assert.equal(writes[0].accounts, undefined)
})
