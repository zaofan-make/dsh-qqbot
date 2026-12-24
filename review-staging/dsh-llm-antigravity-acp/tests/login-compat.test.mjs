import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountEnv, readAccountEmail } from '../lib/accounts.js'
import { readAccountOAuthCredential } from '../lib/cloudcode.js'
import { readStoredCredentialRaw } from '../lib/credential.js'
import { assertSupportedAgyVersion, syncOAuthToken } from '../lib/preflight.js'
import { QuotaReader } from '../lib/quota.js'

const legacy = 'antigravity-oauth-token'
const unified = `${legacy}-unified`
const marker = `${unified}-session`
const fake = id => JSON.stringify({ id_token_email: `${id}@example.test`, token: { access_token: id } })
const missing = async () => ({ code: 1, stdout: '', stderr: '' })
const success = { code: 0, stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [] }] } } }), stderr: '' }

function fixture(t, system = false) {
  const root = mkdtempSync(join(tmpdir(), 'agy-login-compat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const homeDir = join(root, 'home')
  const geminiDir = join(root, 'gemini')
  const appDir = join(geminiDir, 'agy')
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli')
  mkdirSync(cliDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })
  const env = { AGY_UNIFIED_LOGIN: '1' }
  const layout = { id: 'fixture', root, system, homeDir, geminiDir, appDir, env }
  const sync = (mirror = false) => syncOAuthToken(geminiDir, homeDir, mirror, env)
  const put = (dir, name, data, time = 100) => {
    const path = join(dir, name)
    writeFileSync(path, data)
    utimesSync(path, time, time)
  }
  return { layout, cliDir, appDir, put, sync }
}

async function onWindows(fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try { await fn() } finally { Object.defineProperty(process, 'platform', original) }
}

test('#27: unified sign-in reaches ACP, email, Cloud Code and sandbox usage without a legacy copy', async t => {
  const { layout, cliDir, appDir, put, sync } = fixture(t)
  put(cliDir, unified, fake('first'))
  put(cliDir, marker, '')
  sync()
  assert.equal(readFileSync(join(appDir, unified), 'utf8'), fake('first'))
  assert.equal(statSync(join(appDir, marker)).size, 0)
  if (process.platform !== 'win32') assert.equal(statSync(join(appDir, unified)).mode & 0o777, 0o600)
  assert.equal(existsSync(join(appDir, legacy)), false)
  const seeded = statSync(join(appDir, unified))
  sync()
  assert.equal(statSync(join(appDir, unified)).ino, seeded.ino, 'an unchanged token must not be replaced')
  assert.equal(await readAccountEmail(layout, missing, 'android'), 'first@example.test')
  assert.equal((await readAccountOAuthCredential(layout, missing, 'linux')).accessToken, 'first')
  put(appDir, unified, fake('refreshed'), 200)
  sync(false)
  assert.equal(readFileSync(join(cliDir, unified), 'utf8'), fake('first'))
  await onWindows(async () => {
    const env = accountEnv(layout, 'win32')
    const reader = new QuotaReader(() => 'agy', async (argv, _, overlay) => {
      assert.deepEqual(argv, ['agy', 'usage', '--json'])
      assert.equal(overlay.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
      assert.equal(readFileSync(join(cliDir, unified), 'utf8'), fake('refreshed'))
      return success
    }, 0, undefined, undefined, () => '1.5.30')
    assert.equal((await reader.readFor(layout.id, env, true, layout)).status, 'ok')
  })
  assert.equal(existsSync(join(cliDir, legacy)), false)
})

test('#27: marker, not cross-slot mtime, selects the account; explicit opt-out preserves the marker', async t => {
  const { layout, cliDir, appDir, put, sync } = fixture(t)
  put(cliDir, legacy, fake('legacy'), 400)
  put(cliDir, unified, fake('unified'), 100)
  put(cliDir, marker, '')
  put(appDir, legacy, fake('stale'), 500)
  const email = () => readAccountEmail(layout, missing, 'linux')
  assert.equal(await email(), 'unified@example.test')
  sync(true)
  assert.equal(readFileSync(join(appDir, unified), 'utf8'), fake('unified'))
  assert.equal(readFileSync(join(cliDir, legacy), 'utf8'), fake('legacy'))
  layout.env.AGY_UNIFIED_LOGIN = '0'
  put(cliDir, legacy, fake('legacy'), 600)
  sync(true)
  assert.equal(await email(), 'legacy@example.test')
  assert.ok(existsSync(join(cliDir, marker)))
  layout.env.AGY_UNIFIED_LOGIN = 'ON'
  assert.equal(await email(), 'unified@example.test')
  rmSync(join(cliDir, marker))
  sync()
  assert.equal(existsSync(join(appDir, marker)), false)
  assert.equal(await email(), 'legacy@example.test')
})

test('#27: an orphaned unified file, empty token or marker alone never selects an inactive account', async t => {
  const { layout, cliDir, appDir, put, sync } = fixture(t)
  put(cliDir, unified, fake('orphan'))
  assert.equal(await readStoredCredentialRaw(layout, missing, 'android'), undefined)
  put(cliDir, marker, '')
  put(cliDir, unified, '')
  put(cliDir, legacy, fake('wrong'))
  sync(true)
  assert.equal(await readStoredCredentialRaw(layout, missing, 'linux'), undefined)
  assert.equal(existsSync(join(appDir, legacy)), false)
  assert.equal(existsSync(join(appDir, unified)), false)
})

test('#27: marker without a usable token cannot revive or republish the last mirrored login', async t => {
  const { layout, cliDir, put, sync } = fixture(t)
  put(cliDir, unified, fake('old'))
  put(cliDir, marker, '')
  sync()
  rmSync(join(cliDir, unified))
  sync(true)
  assert.equal(existsSync(join(cliDir, unified)), false)
  assert.equal(await readAccountEmail(layout, missing, 'android'), undefined)
})

test('#27: full terminal logout never re-seeds either file slot from its old ACP copy', async t => {
  for (const name of [legacy, unified]) {
    const { layout, cliDir, put, sync } = fixture(t)
    layout.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
    put(cliDir, name, fake('expired'))
    if (name === unified) put(cliDir, marker, '')
    assert.equal(sync(), true)
    rmSync(join(cliDir, name))
    if (name === unified) rmSync(join(cliDir, marker))
    assert.equal(sync(true), false)
    assert.equal(await readAccountEmail(layout, missing, 'android'), undefined)
    assert.equal(existsSync(join(cliDir, name)), false)
    assert.equal(existsSync(join(cliDir, marker)), false)
    put(cliDir, name, fake('new'), 200)
    if (name === unified) put(cliDir, marker, '')
    assert.equal(sync(true), true)
    assert.equal(await readAccountEmail(layout, missing, 'android'), 'new@example.test')
  }
})

test('#27: macOS file-backed unified login is not shadowed by the legacy desktop keychain', async t => {
  const { layout, cliDir, put } = fixture(t, true)
  put(cliDir, marker, '')
  put(cliDir, unified, fake('terminal'))
  const keychain = async () => ({ code: 0, stdout: fake('inactive'), stderr: '' })
  assert.equal(await readAccountEmail(layout, keychain, 'darwin'), 'terminal@example.test')
})

test('#27: mirror rejects an account CLI directory redirected outside its home', { skip: process.platform === 'win32' }, t => {
  const { layout, cliDir, appDir, put, sync } = fixture(t)
  const elsewhere = join(layout.root, 'another-account')
  mkdirSync(elsewhere)
  rmSync(cliDir, { recursive: true })
  symlinkSync(elsewhere, cliDir)
  put(appDir, unified, fake('private'))
  put(appDir, marker, '')
  assert.throws(() => sync(true), /escapes the account sandbox/)
  assert.equal(existsSync(join(elsewhere, unified)), false)
})

test('#27: a pre-seeded unified sandbox mirrors both artifacts, and its desktop keychain stays separate', async t => {
  const { layout, cliDir, appDir, put, sync } = fixture(t)
  put(appDir, unified, fake('seed'))
  put(appDir, marker, '')
  sync(true)
  assert.ok(existsSync(join(cliDir, marker)))
  assert.equal(readFileSync(join(cliDir, unified), 'utf8'), fake('seed'))
  put(join(layout.homeDir, '.gemini'), 'antigravity-unified-session', '')
  const calls = []
  const run = async (argv, _, env) => {
    calls.push([argv, env])
    return { code: 0, stdout: fake('desktop'), stderr: '' }
  }
  assert.equal(await readAccountEmail(layout, run, 'darwin'), 'desktop@example.test')
  assert.deepEqual(calls[0], [['security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity-unified', '-w'], { HOME: layout.homeDir }])
  layout.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  assert.equal(await readAccountEmail(layout, run, 'darwin'), 'seed@example.test')
  assert.equal(calls.length, 1)
})

test('#27: single-process Android needs HTTP MCP; desktop version requirements stay unchanged', () => {
  assert.throws(() => assertSupportedAgyVersion('agy 1.5.25', 'agy', 'android'), /1\.5\.26.*agy update/)
  assert.doesNotThrow(() => assertSupportedAgyVersion('1.5.26', 'agy', 'android'))
  assert.doesNotThrow(() => assertSupportedAgyVersion('1.5.21', 'agy', 'linux'))
})

test('#26: WinCred-only CLI and Cloud Code fallback use noninteractive usage; sign-out clears the cache', async t => {
  const { layout } = fixture(t, true)
  await onWindows(async () => {
    for (const mode of ['cli', 'cloudcode']) {
      const calls = []
      let response = success
      const env = accountEnv(layout, 'win32')
      const reader = new QuotaReader(() => 'agy', async (argv, _, overlay) => {
        calls.push(argv)
        assert.equal(overlay, env)
        return response
      }, 60_000, undefined, () => mode, () => 'Antigravity CLI 1.5.22')
      const query = () => reader.readFor(layout.id, env, true, layout)
      assert.equal((await query()).status, 'ok')
      assert.deepEqual(calls, [['agy', 'usage', '--json']])
      response = { code: 1, stdout: '', stderr: 'network timeout' }
      const transient = await query()
      assert.equal(transient.notSignedIn, undefined)
      assert.equal(transient.groups.length, 1)
      response = { code: 1, stdout: '', stderr: 'Proxy Authentication Required' }
      assert.equal((await query()).notSignedIn, undefined)
      response = { code: 1, stdout: '', stderr: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.' }
      assert.equal((await query()).notSignedIn, true)
      assert.equal(reader.peekFor(layout.id), undefined)
      response = { code: 1, stdout: JSON.stringify({ status: 'ERROR', error: 'Authentication required' }), stderr: '' }
      assert.equal((await query()).notSignedIn, true)
      assert.ok(calls.every(args => args[1] === 'usage'))
    }
  })
})

test('#26: legacy Windows print mode needs positive sign-in evidence, never probes WinCred for pooled accounts', async t => {
  const { layout } = fixture(t, true)
  await onWindows(async () => {
    const calls = []
    let target = 'LegacyGeneric:target=gemini:antigravity'
    const reader = new QuotaReader(() => 'agy', async argv => {
      calls.push(argv)
      return argv[0] === 'cmdkey.exe' ? { code: 0, stdout: target, stderr: '' } : success
    }, 0, undefined, undefined, () => '1.5.21')
    const query = () => reader.readFor(layout.id, accountEnv(layout, 'win32'), true, layout)
    assert.equal((await query()).status, 'ok')
    assert.deepEqual(calls, [['cmdkey.exe', '/list:gemini:antigravity'], ['agy', '-p', '/usage', '--output-format', 'json']])
    target = ''
    assert.equal((await query()).notSignedIn, true)
    layout.system = false
    assert.equal((await query()).notSignedIn, true)
    assert.equal(calls.length, 3)
  })
})
