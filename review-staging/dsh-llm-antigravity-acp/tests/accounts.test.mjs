// Unit tests of the account pool: isolation layout, environment overlay,
// credential sandbox creation, and scheduling.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AccountPool, accountEnv, buildLayouts, cliEnv, emailFromToken, ensureLayout, ensureLoginKeychain,
  familyForModel, isDefaultSystemLabel, loginCommand, parseResetTime, readAccountEmail, SYSTEM_ACCOUNT_ID,
  SYSTEM_ACCOUNT_LABEL, systemAccountLabel,
} from '../lib/accounts.js'
import { readStoredCredentialRaw } from '../lib/credential.js'
import { defaultHome, legacyDefaultHome, migrateLegacyHome } from '../lib/preflight.js'

const profile = (id, extra = {}) => ({ id, displayName: '', home: '', enabled: true, env: {}, ...extra })
/** The machine account as one entry of an account list. */
const systemAccount = (extra = {}) => ({ id: SYSTEM_ACCOUNT_ID, displayName: '', home: '', enabled: true, env: {}, system: true, ...extra })

/** Runner that records argv and succeeds, optionally creating a file. */
function recorder(touch) {
  const calls = []
  const run = async (argv, timeoutMs, env) => {
    calls.push({ argv: [...argv], timeoutMs, env })
    if (touch !== undefined) touch(argv)
    return { code: 0, stdout: '', stderr: '' }
  }
  return { calls, run }
}

test('buildLayouts puts the machine account first and derives one sandbox per profile', () => {
  const layouts = buildLayouts({
    home: '/base',
    accounts: [systemAccount(), profile('work', { displayName: 'Work', env: { HTTPS_PROXY: 'http://127.0.0.1:7890' } })],
  })
  assert.equal(layouts.length, 2)
  const system = layouts[0]
  assert.equal(system.id, SYSTEM_ACCOUNT_ID)
  assert.equal(system.system, true)
  assert.equal(system.enabled, true)
  assert.equal(system.root, undefined)
  assert.equal(system.geminiDir, '/base')
  assert.equal(system.appDir, '/base/agy')
  assert.equal(system.logFile, '/base/acp.log')
  const work = layouts[1]
  assert.equal(work.id, 'work')
  assert.equal(work.label, 'Work')
  assert.equal(work.system, false)
  assert.equal(work.root, '/base/accounts/work')
  assert.equal(work.homeDir, '/base/accounts/work/home')
  assert.equal(work.geminiDir, '/base/accounts/work/gemini')
  assert.equal(work.appDir, '/base/accounts/work/gemini/agy')
  assert.equal(work.logFile, '/base/accounts/work/gemini/acp.log')
  assert.deepEqual(work.env, { HTTPS_PROXY: 'http://127.0.0.1:7890' })
})

test('buildLayouts honours a declared root and can drop the machine account', () => {
  const layouts = buildLayouts({ home: '/base', accounts: [profile('a', { home: '/custom/a', enabled: false })] })
  assert.equal(layouts.length, 1)
  assert.equal(layouts[0].root, '/custom/a')
  assert.equal(layouts[0].geminiDir, '/custom/a/gemini')
  assert.equal(layouts[0].enabled, false)
})

test('buildLayouts assigns directory keys when an account only has a remark', () => {
  const layouts = buildLayouts({
    home: '/base',
    accounts: [profile('', { displayName: '  工作号  ' }), profile('acc-1'), profile('')],
  })
  assert.deepEqual(layouts.map((layout) => [layout.id, layout.label]), [
    ['acc-2', '工作号'],
    ['acc-1', ''],
    ['acc-3', ''],
  ])
  assert.equal(layouts[0].root, '/base/accounts/acc-2')
})

test('buildLayouts leaves a removed account directory in place for the next new account', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  mkdirSync(join(root, 'accounts', 'acc-1'), { recursive: true })
  const layouts = buildLayouts({ home: root, accounts: [profile('', { displayName: '备用' })] })
  assert.equal(layouts[0].id, 'acc-2')
  assert.equal(layouts[0].label, '备用')
  assert.equal(layouts[0].root, join(root, 'accounts', 'acc-2'))
})

test('buildLayouts rejects malformed and duplicate ids and overlong remarks', () => {
  assert.throws(() => buildLayouts({ home: '/base', accounts: [profile('../escape')] }), /must be 1-64 characters/)
  assert.throws(() => buildLayouts({ home: '/base', accounts: [profile('a'), profile('a')] }), /duplicate account id/)
  assert.throws(() => buildLayouts({ home: '/base', accounts: [systemAccount(), profile(SYSTEM_ACCOUNT_ID)] }), /duplicate account id/)
  assert.throws(() => buildLayouts({ home: '/base', accounts: [profile('a', { displayName: '名'.repeat(65) })] }), /remark must be at most 64/)
})

test('accountEnv isolates HOME and never lets a profile override it', () => {
  const [system, work] = buildLayouts({ home: '/base', accounts: [systemAccount(), profile('work', { env: { HOME: '/tmp/evil', HTTPS_PROXY: 'http://p' } })] })
  assert.deepEqual(accountEnv(system, 'darwin'), {})
  assert.deepEqual(accountEnv(work, 'darwin'), { HOME: '/base/accounts/work/home', HTTPS_PROXY: 'http://p' })
  const linux = accountEnv(work, 'linux')
  assert.equal(linux.HOME, '/base/accounts/work/home')
  assert.equal(linux.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/base/accounts/work/.no-dbus-session')
  const win = accountEnv(work, 'win32')
  assert.equal(win.HOME, '/base/accounts/work/home')
  assert.equal(win.USERPROFILE, '/base/accounts/work/home')
  assert.equal(win.APPDATA, join('/base/accounts/work/home', 'AppData', 'Roaming'))
  assert.equal(win.LOCALAPPDATA, join('/base/accounts/work/home', 'AppData', 'Local'))
  assert.equal(win.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
  assert.equal(accountEnv(system, 'win32').AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined)
})

test('cliEnv lists the Windows profile variables explicitly and keeps credentials out', () => {
  const parent = {
    USERPROFILE: 'C:\\Users\\me',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    SystemRoot: 'C:\\Windows',
    Path: 'C:\\Windows\\system32',
    DEEPSEEK_API_KEY: 'sk-secret',
    DSH_HOME: 'C:\\Users\\me\\.dsh',
  }
  const machine = cliEnv(undefined, 'win32', parent)
  assert.equal(machine.USERPROFILE, 'C:\\Users\\me')
  assert.equal(machine.APPDATA, 'C:\\Users\\me\\AppData\\Roaming')
  assert.equal(machine.LOCALAPPDATA, 'C:\\Users\\me\\AppData\\Local')
  assert.equal(machine.SystemRoot, 'C:\\Windows')
  assert.equal(machine.Path, 'C:\\Windows\\system32')
  assert.equal(machine.HOME, homedir())
  assert.equal(machine.DEEPSEEK_API_KEY, undefined)
  assert.equal(machine.DSH_HOME, undefined)
  const overlay = cliEnv({ HOME: 'C:\\pool\\work\\home', HTTPS_PROXY: 'http://p' }, 'win32', parent)
  assert.equal(overlay.HOME, 'C:\\pool\\work\\home')
  assert.equal(overlay.HTTPS_PROXY, 'http://p')
  assert.equal(overlay.USERPROFILE, 'C:\\Users\\me')
  const mixedParent = { UserProfile: 'C:\\Users\\real', LocalAppData: 'C:\\Users\\real\\AppData\\Local', Path: 'C:\\Windows' }
  const isolatedWin = cliEnv({ HOME: 'C:\\pool\\work\\home', USERPROFILE: 'C:\\pool\\work\\home', LOCALAPPDATA: 'C:\\pool\\work\\home\\AppData\\Local' }, 'win32', mixedParent)
  assert.equal(isolatedWin.USERPROFILE, 'C:\\pool\\work\\home')
  assert.equal(Object.hasOwn(isolatedWin, 'UserProfile'), false, 'mixed-case parent UserProfile must not survive alongside USERPROFILE')
  assert.equal(Object.hasOwn(isolatedWin, 'LocalAppData'), false, 'mixed-case parent LocalAppData must not survive alongside LOCALAPPDATA')
  assert.deepEqual(cliEnv(undefined, 'darwin', parent), { HOME: homedir() })
  assert.deepEqual(cliEnv({}, 'linux', parent), {})
})

test('loginCommand quotes paths and scopes HOME only for sandboxed accounts', () => {
  const [system, work] = buildLayouts({ home: '/base', accounts: [systemAccount(), profile('work')] })
  assert.equal(loginCommand(system, '/usr/local/bin/agy', 'darwin'), '/usr/local/bin/agy acp --login')
  assert.equal(loginCommand(work, '/usr/local/bin/agy', 'darwin'), 'HOME=/base/accounts/work/home /usr/local/bin/agy acp --login')
  const spaced = buildLayouts({ home: '/base dir', accounts: [profile('w')] })
  assert.match(loginCommand(spaced[0], '/opt/my agy/agy', 'darwin'), /^HOME='\/base dir\/accounts\/w\/home' '\/opt\/my agy\/agy' acp --login$/)
  assert.equal(
    loginCommand(system, 'C:\\Program Files\\agy\\agy.exe', 'win32'),
    "& 'C:\\Program Files\\agy\\agy.exe' acp --login",
  )
  assert.equal(
    loginCommand(work, 'C:\\agy\\agy.exe', 'win32'),
    "$env:USERPROFILE='/base/accounts/work/home'; $env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'; & 'C:\\agy\\agy.exe' acp --login",
  )
})

test('readStoredCredentialRaw finds CLI token files for system accounts on win32 and linux', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-win-syscred-'))
  try {
    const cliDir = join(root, '.gemini', 'antigravity-cli')
    mkdirSync(cliDir, { recursive: true })
    writeFileSync(join(cliDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'sys-win@example.com', access_token: 'tok' }))
    const layout = { system: true, homeDir: root, appDir: join(root, 'missing-appdir') }
    const winRaw = await readStoredCredentialRaw(layout, async () => ({ code: 1, stdout: '', stderr: '' }), 'win32')
    assert.ok(winRaw !== undefined)
    assert.equal(emailFromToken(winRaw), 'sys-win@example.com')
    const darwinRaw = await readStoredCredentialRaw(layout, async () => ({ code: 1, stdout: '', stderr: '' }), 'darwin')
    assert.equal(darwinRaw, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('familyForModel groups models by their quota window', () => {
  assert.equal(familyForModel('gemini-4-argon'), 'gemini')
  assert.equal(familyForModel('claude-5-5-sonnet'), 'claude')
  assert.equal(familyForModel('gpt-oss-120b-medium'), 'gpt-oss')
})

test('parseResetTime and emailFromToken read plain JSON, go-keyring-base64, and JWT claims', () => {
  assert.equal(parseResetTime('2026-11-10T00:57:18Z'), Date.parse('2026-11-10T00:57:18Z'))
  assert.equal(parseResetTime(''), undefined)
  assert.equal(parseResetTime('later'), undefined)
  assert.equal(emailFromToken(JSON.stringify({ id_token_email: 'a@b.c' })), 'a@b.c')
  const keyringEncoded = `go-keyring-base64:${Buffer.from(JSON.stringify({ token: 'x', id_token_email: 'keyring@example.com' })).toString('base64')}\n`
  assert.equal(emailFromToken(keyringEncoded), 'keyring@example.com')
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'jwt@example.com' })).toString('base64url')
  assert.equal(emailFromToken(JSON.stringify({ id_token: `hdr.${jwtPayload}.sig` })), 'jwt@example.com')
  assert.equal(emailFromToken('{"id_token_email":""}'), undefined)
  assert.equal(emailFromToken('not json'), undefined)
})

test('ensureLoginKeychain creates one empty-password keychain and never touches the default one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  const [work] = buildLayouts({ home: join(root, 'base'), accounts: [profile('work')] })
  const { calls, run } = recorder((argv) => {
    if (argv[1] === 'create-keychain') {
      mkdirSync(join(work.homeDir, 'Library', 'Keychains'), { recursive: true })
      writeFileSync(argv[4], '')
    }
  })
  assert.equal(await ensureLoginKeychain(work, run), true)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].argv, ['security', 'create-keychain', '-p', '', join(work.homeDir, 'Library', 'Keychains', 'login.keychain-db')])
  assert.deepEqual(calls[1].argv, ['security', 'set-keychain-settings', join(work.homeDir, 'Library', 'Keychains', 'login.keychain-db')])
  for (const call of calls) assert.equal(call.env.HOME, work.homeDir)
  assert.equal(calls.some(call => call.argv.includes('default-keychain')), false)
  // An account that already owns a keychain issues no command at all.
  const again = recorder()
  assert.equal(await ensureLoginKeychain(work, again.run), false)
  assert.equal(again.calls.length, 0)
})

test('ensureLoginKeychain surfaces a creation failure instead of pretending success', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  const [work] = buildLayouts({ home: join(root, 'base'), accounts: [profile('work')] })
  const run = async () => ({ code: 1, stdout: '', stderr: 'denied' })
  await assert.rejects(() => ensureLoginKeychain(work, run), /could not create the isolated keychain/)
})

test('ensureLayout prepares the isolated home by mode and skips the keychain for the machine account', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  const [system, work] = buildLayouts({ home: join(root, 'base'), accounts: [systemAccount(), profile('work')] })
  const machine = recorder()
  assert.equal(await ensureLayout(system, machine.run, 'darwin'), false)
  assert.equal(machine.calls.length, 0)
  // Seed legacy bridge directories on `work` to verify default `native` mode cleans them up.
  mkdirSync(join(work.geminiDir, 'config', 'plugins', 'dsh-bridge', 'agents'), { recursive: true })
  writeFileSync(join(work.geminiDir, 'config', 'plugins', 'dsh-bridge', 'agents', 'dsh-bridge.md'), 'legacy')
  mkdirSync(join(work.geminiDir, 'agy', 'plugin_data', 'dsh-bridge'), { recursive: true })
  writeFileSync(join(work.geminiDir, 'agy', 'plugin_data', 'dsh-bridge', 'state.json'), '{}')
  const sandboxed = recorder((argv) => {
    if (argv[1] !== 'create-keychain') return
    mkdirSync(join(work.homeDir, 'Library', 'Keychains'), { recursive: true })
    writeFileSync(argv[4], '')
  })
  assert.equal(await ensureLayout(work, sandboxed.run, 'darwin'), true)
  assert.ok(existsSync(join(work.homeDir, 'Library', 'Keychains', 'login.keychain-db')))
  assert.equal(existsSync(join(work.geminiDir, 'config', 'plugins', 'dsh-bridge')), false)
  assert.equal(existsSync(join(work.geminiDir, 'agy', 'plugin_data', 'dsh-bridge')), false)
  // Passing `'bridge'` writes `dsh-bridge.md` again.
  await ensureLayout(work, sandboxed.run, 'darwin', 'bridge')
  assert.ok(existsSync(join(work.geminiDir, 'config', 'plugins', 'dsh-bridge', 'agents', 'dsh-bridge.md')))
  // Linux never creates a keychain: the broken session bus forces the file store.
  const linux = recorder()
  const [onlyLinux] = buildLayouts({ home: join(root, 'base'), accounts: [profile('l')] })
  assert.equal(await ensureLayout(onlyLinux, linux.run, 'linux'), false)
  assert.equal(linux.calls.length, 0)
})

test('readAccountEmail prefers the sandboxed keychain and falls back to the token file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  const [work] = buildLayouts({ home: join(root, 'base'), accounts: [profile('work')] })
  mkdirSync(work.appDir, { recursive: true })
  writeFileSync(join(work.appDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'file@example.com' }))
  const fromFile = await readAccountEmail(work, async () => ({ code: 1, stdout: '', stderr: 'not found' }), 'darwin')
  assert.equal(fromFile, 'file@example.com')
  const fromKeychain = await readAccountEmail(work, async () => ({ code: 0, stdout: JSON.stringify({ id_token_email: 'key@example.com' }), stderr: '' }), 'darwin')
  assert.equal(fromKeychain, 'key@example.com')
  const empty = await readAccountEmail(work, async () => ({ code: 1, stdout: '', stderr: '' }), 'linux')
  assert.equal(empty, 'file@example.com')
})

test('readAccountEmail unlocks the sandboxed keychain first and skips a keychain blob that carries no email', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  const [work] = buildLayouts({ home: join(root, 'base'), accounts: [profile('work')] })
  mkdirSync(join(work.homeDir, 'Library', 'Keychains'), { recursive: true })
  writeFileSync(join(work.homeDir, 'Library', 'Keychains', 'login.keychain-db'), '')
  mkdirSync(work.appDir, { recursive: true })
  writeFileSync(join(work.appDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'file@example.com' }))
  const calls = []
  const run = async (argv, timeoutMs, env) => {
    calls.push({ argv: [...argv], timeoutMs, env })
    return { code: 0, stdout: 'not json', stderr: '' }
  }
  const email = await readAccountEmail(work, run, 'darwin')
  assert.equal(email, 'file@example.com', 'an unusable keychain payload falls back to the token file')
  assert.deepEqual(calls[0].argv, ['security', 'unlock-keychain', '-p', '', join(work.homeDir, 'Library', 'Keychains', 'login.keychain-db')])
  assert.equal(calls[0].timeoutMs, 5_000)
  assert.deepEqual(calls[0].env, { HOME: work.homeDir })
  assert.deepEqual(calls[1].argv, ['security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'])
  assert.equal(calls[1].timeoutMs, 10_000)
  assert.deepEqual(calls[1].env, { HOME: work.homeDir })
})

test('readAccountEmail never unlocks or scopes HOME for the machine account', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-accounts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [system] = buildLayouts({ home: join(root, 'base'), accounts: [systemAccount()] })
  const isolated = { ...system, homeDir: join(root, 'machine-home') }
  const calls = []
  const run = async (argv, timeoutMs, env) => {
    calls.push({ argv: [...argv], timeoutMs, env })
    return { code: 1, stdout: '', stderr: 'not found' }
  }
  assert.equal(await readAccountEmail(isolated, run, 'darwin'), undefined)
  assert.deepEqual(calls, [{
    argv: ['security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
    timeoutMs: 10_000,
    env: undefined,
  }])
  mkdirSync(join(isolated.homeDir, '.gemini'), { recursive: true })
  writeFileSync(join(isolated.homeDir, '.gemini', 'antigravity-unified-session'), '1')
  calls.length = 0
  assert.equal(await readAccountEmail(isolated, run, 'darwin'), undefined)
  assert.deepEqual(calls, [{
    argv: ['security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity-unified', '-w'],
    timeoutMs: 10_000,
    env: undefined,
  }])
})

test('the scheduler keeps a conversation on its account while it is usable', () => {
  const layouts = buildLayouts({ home: '/base', accounts: [systemAccount(), profile('a'), profile('b')] })
  const pool = new AccountPool(layouts)
  pool.touch('a', 100)
  pool.touch('b', 200)
  assert.equal(pool.choose('gemini')?.id, SYSTEM_ACCOUNT_ID, 'the least recently used account takes a new conversation')
  assert.equal(pool.choose('gemini', 'b')?.id, 'b', 'a sticky account is kept for cache affinity')
  pool.exhaust('b', 'gemini', Date.now() + 60_000)
  assert.notEqual(pool.choose('gemini', 'b')?.id, 'b', 'a parked account loses its stickiness')
})

test('cooldowns are per family and expire on the reset time the CLI reported', () => {
  const layouts = buildLayouts({ home: '/base', accounts: [profile('a')] })
  const pool = new AccountPool(layouts)
  const until = Date.now() + 3_600_000
  pool.exhaust('a', 'claude', until)
  assert.equal(pool.cooldownMs('a', 'claude') > 0, true)
  assert.equal(pool.cooldownMs('a', 'gemini'), 0, 'an exhausted Claude window never blocks Gemini')
  assert.deepEqual(pool.cooldowns('a').map(row => row.family), ['claude'])
  assert.equal(pool.choose('claude'), undefined)
  assert.equal(pool.choose('gemini')?.id, 'a')
  pool.clear('a')
  assert.equal(pool.cooldownMs('a', 'claude'), 0)
})

test('exhaustFor falls back to a bounded cooldown when no reset time is known', () => {
  const layouts = buildLayouts({ home: '/base', accounts: [profile('a')] })
  const pool = new AccountPool(layouts)
  const before = Date.now()
  const until = pool.exhaustFor('a', 'gemini', undefined)
  assert.ok(until >= before + 9 * 60_000 && until <= before + 11 * 60_000)
  const named = pool.exhaustFor('a', 'gemini', '2026-11-14T02:58:38Z')
  assert.equal(named, Date.parse('2026-11-14T02:58:38Z'))
})

test('disabled accounts never receive traffic', () => {
  const layouts = buildLayouts({ home: '/base', accounts: [systemAccount(), profile('a', { enabled: false })] })
  const pool = new AccountPool(layouts)
  assert.equal(pool.choose('gemini')?.id, SYSTEM_ACCOUNT_ID)
  const onlyDisabled = new AccountPool(buildLayouts({ home: '/base', accounts: [profile('a', { enabled: false })] }))
  assert.equal(onlyDisabled.choose('gemini'), undefined)
})

test('sync keeps cooldowns and recency of surviving accounts', () => {
  const pool = new AccountPool(buildLayouts({ home: '/base', accounts: [profile('a'), profile('b')] }))
  pool.exhaust('a', 'gemini', Date.now() + 600_000)
  pool.touch('b', 42)
  pool.sync(buildLayouts({ home: '/base', accounts: [profile('a'), profile('c')] }))
  assert.equal(pool.cooldownMs('a', 'gemini') > 0, true)
  assert.deepEqual(pool.list().map(layout => layout.id), ['a', 'c'])
  assert.equal(pool.lastUsed('b'), 0, 'a removed account stops being tracked')
})

test('AccountPool enforces priority tiers and proportional weights with automatic P2 failover', () => {
  const layouts = buildLayouts({
    home: '/base',
    accounts: [
      profile('p1-a', { priority: 1, weight: 3 }),
      profile('p1-b', { priority: 1, weight: 1 }),
      profile('p2-fallback', { priority: 2, weight: 5 }),
    ],
  })
  const pool = new AccountPool(layouts)
  const sequence = []
  for (let i = 1; i <= 8; i += 1) {
    const chosen = pool.choose('gemini', undefined, i * 10)
    sequence.push(chosen.id)
    pool.touch(chosen.id, i * 10)
  }
  assert.equal(sequence.includes('p2-fallback'), false, 'P2 stays in reserve while P1 accounts are healthy')
  assert.equal(sequence.filter(id => id === 'p1-a').length, 6, 'weight 3 serves 75% of turns')
  assert.equal(sequence.filter(id => id === 'p1-b').length, 2, 'weight 1 serves 25% of turns')

  // Exhaust both P1 accounts on Gemini -> seamlessly falls over to P2!
  pool.exhaust('p1-a', 'gemini', Date.now() + 60_000)
  pool.exhaust('p1-b', 'gemini', Date.now() + 60_000)
  assert.equal(pool.choose('gemini')?.id, 'p2-fallback')
})

test('buildLayouts turns a system entry into this Mac and always enables it', () => {
  const [system] = buildLayouts({
    home: '/base',
    accounts: [systemAccount({ displayName: '  我的机器  ', enabled: false, home: '/ignored' })],
  })
  assert.equal(system.id, SYSTEM_ACCOUNT_ID)
  assert.equal(system.system, true)
  assert.equal(system.enabled, true, 'the machine account is enabled by its presence in the list')
  assert.equal(system.label, '我的机器')
  assert.equal(system.root, undefined)
  assert.equal(system.declaredHome, '')
  assert.equal(system.homeDir, homedir())
  assert.equal(system.geminiDir, '/base')
  assert.equal(system.appDir, '/base/agy')
})

test('buildLayouts defaults an unnamed system entry to the default id and the machine label', () => {
  const [system] = buildLayouts({ home: '/base', accounts: [systemAccount({ id: '' })] })
  assert.equal(system.id, SYSTEM_ACCOUNT_ID)
  assert.equal(system.label, SYSTEM_ACCOUNT_LABEL)
  assert.equal(systemAccountLabel('darwin'), 'This Mac')
  assert.equal(systemAccountLabel('win32'), 'This PC')
  assert.equal(systemAccountLabel('linux'), 'This PC')
  assert.equal(isDefaultSystemLabel('This Mac'), true)
  assert.equal(isDefaultSystemLabel('This PC'), true)
  assert.equal(isDefaultSystemLabel('Work PC'), false)
  assert.equal(system.contextWindow, 0)
  assert.deepEqual(system.visibleModels, [])
})

test('a system entry keeps the id it declares', () => {
  const [system] = buildLayouts({ home: '/base', accounts: [systemAccount({ id: 'this-mac' })] })
  assert.equal(system.id, 'this-mac')
  assert.equal(system.system, true)
})

test('the scheduler no longer filters accounts by model family', () => {
  const layouts = buildLayouts({ home: '/base', accounts: [profile('a'), profile('b')] })
  const pool = new AccountPool(layouts)
  // One Claude window parks every account on Claude: only cooldowns, not a
  // family gate, decide who serves what.
  pool.exhaust('a', 'claude', Date.now() + 60_000)
  assert.equal(pool.choose('claude')?.id, 'b')
  assert.equal(pool.choose('gemini')?.id, 'a')
})

test('AccountPool.choose favors higher remaining quota on equal load and weights round-robin by remaining fraction', () => {
  const pool = new AccountPool(buildLayouts({
    home: mkdtempSync(join(tmpdir(), 'agy-quota-weight-')),
    accounts: [
      { id: 'a', displayName: 'A', home: '', enabled: true, env: {}, contextWindow: 0, priority: 1, weight: 1 },
      { id: 'b', displayName: 'B', home: '', enabled: true, env: {}, contextWindow: 0, priority: 1, weight: 1 },
    ],
  }))
  const quota = { a: 0.2, b: 0.8 }
  const now = Date.now()
  // On equal picks (0 vs 0), higher remaining fraction wins first.
  const first = pool.choose('gemini', undefined, now, undefined, undefined, id => quota[id])
  assert.equal(first?.id, 'b')
  pool.touch('b', now)

  // Over 10 fresh picks, `b` (0.8) receives roughly 4x as many picks as `a` (0.2).
  const counts = { a: 0, b: 1 }
  for (let i = 1; i < 10; i++) {
    const picked = pool.choose('gemini', undefined, now + i, undefined, undefined, id => quota[id])
    assert.ok(picked)
    counts[picked.id] += 1
    pool.touch(picked.id, now + i)
  }
  assert.equal(counts.b, 8)
  assert.equal(counts.a, 2)
})

test('defaultHome resolves storages/antigravity-acp and legacyDefaultHome resolves cache/antigravity-acp', () => {
  const customDshHome = join(tmpdir(), 'dsh-home-custom')
  assert.equal(defaultHome({ DSH_HOME: customDshHome }), join(customDshHome, 'storages', 'antigravity-acp'))
  assert.equal(legacyDefaultHome({ DSH_HOME: customDshHome }), join(customDshHome, 'cache', 'antigravity-acp'))
  assert.equal(defaultHome({}), join(homedir(), '.dsh', 'storages', 'antigravity-acp'))
  assert.equal(legacyDefaultHome({}), join(homedir(), '.dsh', 'cache', 'antigravity-acp'))
})

test('migrateLegacyHome moves persistent accounts and catalog state while ignoring wiped symlink skeletons', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-migrate-'))
  try {
    // 1. Move a full legacy tree when target does not exist yet.
    const legacyA = join(root, 'a-legacy')
    const targetA = join(root, 'a-target')
    const kcDirA = join(legacyA, 'accounts', 'acc-1', 'home', 'Library', 'Keychains')
    mkdirSync(kcDirA, { recursive: true })
    writeFileSync(join(kcDirA, 'login.keychain-db'), 'kc-bytes')
    writeFileSync(join(legacyA, 'catalog.json'), '{}')
    const resA = migrateLegacyHome(targetA, legacyA)
    assert.equal(resA.moved, true)
    assert.deepEqual(resA.accountsMoved, ['acc-1'])
    assert.equal(readFileSync(join(targetA, 'accounts', 'acc-1', 'home', 'Library', 'Keychains', 'login.keychain-db'), 'utf8'), 'kc-bytes')
    assert.equal(readFileSync(join(targetA, 'catalog.json'), 'utf8'), '{}')
    assert.equal(existsSync(legacyA), false)

    // 2. Merge missing accounts into an existing target without overwriting existing accounts.
    const legacyB = join(root, 'b-legacy')
    const targetB = join(root, 'b-target')
    const keepKc = join(targetB, 'accounts', 'acc-keep', 'home', 'Library', 'Keychains')
    mkdirSync(keepKc, { recursive: true })
    writeFileSync(join(keepKc, 'login.keychain-db'), 'target-keep')
    for (const [id, data] of [['acc-keep', 'legacy-old'], ['acc-new', 'legacy-new']]) {
      const kc = join(legacyB, 'accounts', id, 'home', 'Library', 'Keychains')
      mkdirSync(kc, { recursive: true })
      writeFileSync(join(kc, 'login.keychain-db'), data)
    }
    const resB = migrateLegacyHome(targetB, legacyB)
    assert.equal(resB.moved, true)
    assert.deepEqual(resB.accountsMoved, ['acc-new'])
    assert.equal(readFileSync(join(targetB, 'accounts', 'acc-keep', 'home', 'Library', 'Keychains', 'login.keychain-db'), 'utf8'), 'target-keep')
    assert.equal(readFileSync(join(targetB, 'accounts', 'acc-new', 'home', 'Library', 'Keychains', 'login.keychain-db'), 'utf8'), 'legacy-new')

    // 3. Ignore a wiped cache skeleton containing only empty dirs and a dangling symlink.
    const legacyC = join(root, 'c-legacy')
    const targetC = join(root, 'c-target')
    const cliDirC = join(legacyC, 'accounts', 'acc-wiped', 'home', '.gemini', 'antigravity-cli')
    mkdirSync(cliDirC, { recursive: true })
    symlinkSync('log/cli-missing.log', join(cliDirC, 'cli.log'))
    const resC = migrateLegacyHome(targetC, legacyC)
    assert.equal(resC.moved, false)
    assert.deepEqual(resC.accountsMoved, [])
    assert.equal(existsSync(targetC), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
